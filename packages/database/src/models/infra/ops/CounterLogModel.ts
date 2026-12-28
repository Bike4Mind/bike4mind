import '../../../registerMongoosePlugins';
import mongoose from 'mongoose';
import {
  AI_USAGE_TRANSACTION_TYPES,
  ACTIVITY_INSIGHTS_MAX_SUBJECTS,
  ACTIVITY_INSIGHTS_METRICS_MAX_TIME_MS,
  ACTIVITY_INSIGHTS_PERSON_ID_PATTERN,
  ACTIVITY_INSIGHTS_DELETED_SUBJECT_ID,
  AiEvents,
  ICounterLog,
  ICounterLogDocument,
  ICounterLogRepository,
  IUserDocument,
  FacetResults,
  parseInternalStaffDomains,
  internalStaffEmailRegex,
  internalAccountCondition,
  type TopUserResult,
} from '@bike4mind/common';
import { dayjs } from '@bike4mind/common';
import utc from 'dayjs/plugin/utc';

// Ensure UTC plugin is available (it should already be extended in @bike4mind/utils)
dayjs.extend(utc);
import BaseRepository from '@bike4mind/db-core';
import { CreditTransaction } from '../../billing/CreditTransactionModel';

export interface ICounterLogModel extends mongoose.Model<ICounterLogDocument, {}, {}>, ICounterLogRepository {}

function newAccountExpression(createdAtField: string, windowEnd: Date) {
  return {
    $and: [
      { $gt: [createdAtField, dayjs(windowEnd).subtract(168, 'hours').toDate()] },
      { $lte: [createdAtField, windowEnd] },
    ],
  };
}

/**
 * Date ranges for `metricsByDate`. The `week*` range is the report's main window (named for the
 * weekly report; a daily report's is one day), `lastWeek*` the comparison window, and `month*`
 * the weekly report's 4-week baseline. All bounds are inclusive.
 */
type ReportWindows = {
  weekStart: Date;
  weekEnd: Date;
  lastWeekStart: Date;
  lastWeekEnd: Date;
  monthStart: Date | null;
  monthEnd: Date | null;
  lastMonthStart: Date | null;
  lastMonthEnd: Date | null;
  /** Elapsed ms of a partial current week; the 4-week baselines are then clipped to the same offset. */
  weekSpanMs: number | null;
};

/** Daily: the rolling 24 hours for today, else the UTC day; compared with the same span 7 days earlier. */
function dailyReportWindows(date: string): ReportWindows {
  const now = dayjs().utc();
  const queryDate = dayjs.utc(date);
  const isToday = queryDate.startOf('day').isSame(now.startOf('day'));
  const weekStart = isToday ? now.subtract(24, 'hours') : queryDate.startOf('day');
  const weekEnd = isToday ? now : queryDate.endOf('day');

  return {
    weekStart: weekStart.toDate(),
    weekEnd: weekEnd.toDate(),
    lastWeekStart: weekStart.subtract(7, 'days').startOf('day').toDate(),
    lastWeekEnd: weekEnd.subtract(7, 'days').endOf('day').toDate(),
    monthStart: null,
    monthEnd: null,
    lastMonthStart: null,
    lastMonthEnd: null,
    weekSpanMs: null,
  };
}

/**
 * Weekly: [startDate 00:00, endDate 23:59:59.999] UTC, the same span 7 days earlier, and as the
 * 4-week baseline the 28 days before this week (`month*`) and the 28 days before those
 * (`lastMonth*`), so `fourWeekAverage` is a true average of the four preceding weeks.
 * A week still in progress is clipped to now, and the comparison windows to the same elapsed span.
 */
function weeklyReportWindows(startDate: string, endDate: string): ReportWindows {
  const weekStart = dayjs.utc(startDate).startOf('day');
  let weekEnd = dayjs.utc(endDate).endOf('day');
  if (!weekStart.isValid() || !weekEnd.isValid() || weekEnd.isBefore(weekStart)) {
    throw new Error(`Invalid weekly report range: ${startDate} to ${endDate}`);
  }
  const now = dayjs().utc();
  const isPartial = !weekStart.isAfter(now) && now.isBefore(weekEnd);
  if (isPartial) weekEnd = now;
  const monthStart = weekStart.subtract(28, 'days');
  const lastMonthStart = monthStart.subtract(28, 'days');

  return {
    weekStart: weekStart.toDate(),
    weekEnd: weekEnd.toDate(),
    lastWeekStart: weekStart.subtract(7, 'days').toDate(),
    lastWeekEnd: weekEnd.subtract(7, 'days').toDate(),
    monthStart: monthStart.toDate(),
    monthEnd: weekStart.subtract(1, 'millisecond').toDate(),
    lastMonthStart: lastMonthStart.toDate(),
    lastMonthEnd: monthStart.subtract(1, 'millisecond').toDate(),
    weekSpanMs: isPartial ? now.diff(weekStart) : null,
  };
}

/** Keeps events whose offset within their own 7-day block (blocks aligned to `anchor`) is below `spanMs`. */
function sameElapsedSpanExpression(anchor: Date | null, spanMs: number) {
  return { $lt: [{ $mod: [{ $subtract: ['$datetime', anchor] }, 7 * 24 * 60 * 60 * 1000] }, spanMs] };
}

export type YoungAccountSpender = {
  userId: string;
  creditsSpent: number;
  accountCreatedAt: Date;
  /** Null when the account never reached Stripe checkout, itself a signal for a big spender. */
  stripeCustomerId: string | null;
  /** Null for an account with no email on file. */
  email: string | null;
  /** The balance when the alert ran; below zero when spend ran past it. */
  currentCredits: number;
};

export type YoungAccountSpendSummary = {
  totalCredits: number;
  accountCount: number;
  topSpenders: YoungAccountSpender[];
};

/**
 * Per-user AI credit spend in [start, end) for accounts created in the 168 hours before `end` and
 * not banned, dispute-pending, suspended or exempted from the new-account spend cap, highest spend first. Shares newAccountExpression with the report's `isNew` flag.
 */
function buildYoungAccountSpendPipeline(start: Date, end: Date): mongoose.PipelineStage[] {
  return [
    {
      $match: {
        ownerType: 'User',
        type: { $in: [...AI_USAGE_TRANSACTION_TYPES] },
        createdAt: { $gte: start, $lt: end },
      },
    },
    { $group: { _id: '$ownerId', creditsSpent: { $sum: { $abs: '$credits' } } } },
    { $match: { creditsSpent: { $gt: 0 } } },
    { $addFields: { userObjectId: { $convert: { input: '$_id', to: 'objectId', onError: null } } } },
    {
      $lookup: {
        from: 'users',
        localField: 'userObjectId',
        foreignField: '_id',
        as: 'user',
      },
    },
    { $unwind: '$user' },
    {
      $match: {
        $expr: newAccountExpression('$user.createdAt', end),
        // An account already locked can no longer spend, so it must not keep re-tripping the alert or
        // crowd the top-spender list. Must stay in sync with accountBlockReasons
        // (b4m-core/services/src/userService/accountState.ts).
        'user.isBanned': { $ne: true },
        'user.disputePending': { $ne: true },
        'user.moderation.status': { $ne: 'suspended' },
        // An admin approved this account's fast spend.
        'user.newAccountSpendCapLifted': { $ne: true },
      },
    },
    {
      $project: {
        _id: 0,
        userId: '$_id',
        creditsSpent: 1,
        accountCreatedAt: '$user.createdAt',
        stripeCustomerId: { $ifNull: ['$user.stripeCustomerId', null] },
        email: { $ifNull: ['$user.email', null] },
        currentCredits: { $ifNull: ['$user.currentCredits', 0] },
      },
    },
    { $sort: { creditsSpent: -1, userId: 1 } },
  ];
}

// CounterLog.userId is a free-form string and real rows carry non-ObjectId values such as
// 'SYSTEM'. Every user $lookup below therefore derives userObjectId with
// `$convert ... onError: null` rather than `$toObjectId`: one such row makes $toObjectId abort the
// whole aggregation, while $convert yields null and that single row simply fails to join. Keep any
// new user join in this file on the same form.

const DAILY_TOP_USERS = 20;
/**
 * Credits are fetched after the event ranking, for candidates only, so the event facet
 * over-fetches: a credits tie-break can then reorder users tied on events at the cut.
 */
const DAILY_TOP_USER_CANDIDATES = 50;

class CounterLogRepository extends BaseRepository<ICounterLogDocument> implements ICounterLogRepository {
  constructor(model: ICounterLogModel) {
    super(model);
  }

  /** In-window AI credit spend per user, for the given leaderboard candidates only. */
  private async findCreditsSpentByUsers(userIds: string[], start: Date, end: Date): Promise<Map<string, number>> {
    if (userIds.length === 0) return new Map();
    const spend = await CreditTransaction.aggregate<{ _id: string; creditsSpent: number }>([
      {
        $match: {
          ownerType: 'User',
          ownerId: { $in: userIds },
          type: { $in: [...AI_USAGE_TRANSACTION_TYPES] },
          createdAt: { $gte: start, $lte: end },
        },
      },
      { $group: { _id: '$ownerId', creditsSpent: { $sum: { $abs: '$credits' } } } },
    ]).allowDiskUse(true);
    return new Map(spend.map(({ _id, creditsSpent }) => [String(_id), creditsSpent]));
  }

  async findYoungAccountSpend(start: Date, end: Date, limit: number): Promise<YoungAccountSpendSummary> {
    const rows = await CreditTransaction.aggregate<YoungAccountSpender>(
      buildYoungAccountSpendPipeline(start, end)
    ).allowDiskUse(true);
    return {
      totalCredits: rows.reduce((sum, row) => sum + row.creditsSpent, 0),
      accountCount: rows.length,
      topSpenders: rows.slice(0, limit),
    };
  }

  async findRecentByUserIdAndHasMetadata(userId: string): Promise<ICounterLogDocument[]> {
    const result = await this.model
      .find({ userId, metadata: { $exists: true } })
      .sort({ createdAt: -1 })
      .limit(10);

    return result;
  }

  async findAllWithUserByDate(date: string): Promise<(ICounterLog & { user: IUserDocument })[]> {
    const pipeline = [
      {
        $match: {
          datetime: {
            $gte: new Date(date),
            $lt: new Date(new Date(date).setDate(new Date(date).getDate() + 1)),
          },
        },
      },
      {
        $addFields: {
          userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'userObjectId',
          foreignField: '_id',
          as: 'user',
        },
      },
      {
        $unwind: {
          path: '$user',
          preserveNullAndEmptyArrays: true,
        },
      },
    ];

    const result = this.model.aggregate(pipeline, {
      allowDiskUse: true, // For large datasets
      hint: { datetime: 1 }, // Use the datetime index for initial filtering
    });

    return result;
  }

  async findAllWithUserByDateRange(
    startDate: string,
    endDate: string
  ): Promise<(ICounterLog & { user: IUserDocument })[]> {
    // UTC, matching the weekly report's metricsByDate window.
    const start = dayjs.utc(startDate).startOf('day').toDate();
    const end = dayjs.utc(endDate).endOf('day').toDate();

    const pipeline = [
      {
        $match: {
          datetime: {
            $gte: start,
            $lte: end,
          },
        },
      },
      {
        $addFields: {
          userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'userObjectId',
          foreignField: '_id',
          as: 'user',
        },
      },
      {
        $unwind: {
          path: '$user',
          preserveNullAndEmptyArrays: true,
        },
      },
    ];

    return this.model.aggregate(pipeline, {
      allowDiskUse: true, // For large datasets
      hint: { datetime: 1 }, // Use the datetime index for initial filtering
    });
  }

  /** Most active users: events first, then in-window credits, then id so equal rows keep a stable order. */
  private async rankDailyTopUsers(candidates: TopUserResult[], start: Date, end: Date): Promise<TopUserResult[]> {
    const creditsByUser = await this.findCreditsSpentByUsers(
      candidates.map(user => user._id),
      start,
      end
    );
    return candidates
      .map(user => ({ ...user, creditsSpent: creditsByUser.get(user._id) ?? 0 }))
      .sort(
        (first, second) =>
          second.interactions - first.interactions ||
          second.creditsSpent - first.creditsSpent ||
          (first._id < second._id ? -1 : first._id > second._id ? 1 : 0)
      )
      .slice(0, DAILY_TOP_USERS);
  }

  async metricsByDate(date: string, startDate?: string, privacySubjectLimit?: number): Promise<FacetResults[]> {
    const isWeeklyReport = !!startDate;
    const {
      weekStart: weekStartDate,
      weekEnd: weekEndDate,
      lastWeekStart,
      lastWeekEnd,
      monthStart,
      monthEnd,
      lastMonthStart,
      lastMonthEnd,
      weekSpanMs,
    } = startDate ? weeklyReportWindows(startDate, date) : dailyReportWindows(date);

    // Internal = admin/system/synthetic flag, or an email on the shared
    // NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS list. The same condition marks internal users,
    // and its negation is what DAU, WAU and the leaderboard count.
    const internalStaffRegex = internalStaffEmailRegex(
      parseInternalStaffDomains(process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS)
    );
    const isInternalUser = (userPath: string) => internalAccountCondition(userPath, internalStaffRegex);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const facetStages: any = {
      // For daily reports, last24h is the main metric
      last24h: [
        {
          $match: {
            datetime: {
              $gte: weekStartDate,
              $lte: weekEndDate,
            },
          },
        },
        {
          $group: {
            _id: '$counterName',
            count: { $sum: 1 },
          },
        },
      ],
      // Same window as last24h: the whole startDate..date range for a weekly report, the
      // rolling 24 hours (today) or the UTC day (past dates) for a daily one.
      thisWeek: [
        {
          $match: {
            datetime: {
              $gte: weekStartDate,
              $lte: weekEndDate,
            },
          },
        },
        {
          $group: {
            _id: '$counterName',
            count: { $sum: 1 },
          },
        },
      ],
      // Previous period data (last 24 hours or last week)
      lastWeek: [
        {
          $match: {
            datetime: {
              $gte: lastWeekStart,
              $lte: lastWeekEnd,
            },
          },
        },
        {
          $group: {
            _id: '$counterName',
            count: { $sum: 1 },
          },
        },
      ],
      // User metrics are needed for both reports
      allUsers: [
        {
          $match: {
            datetime: {
              $gte: weekStartDate,
              $lte: weekEndDate,
            },
          },
        },
        {
          $group: {
            _id: '$userId',
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
          },
        },
      ],
      internalUsers: [
        {
          $match: {
            datetime: {
              $gte: weekStartDate,
              $lte: weekEndDate,
            },
          },
        },
        {
          $addFields: {
            userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
          },
        },
        {
          $lookup: {
            from: 'users',
            localField: 'userObjectId',
            foreignField: '_id',
            as: 'user',
          },
        },
        {
          $unwind: {
            path: '$user',
            preserveNullAndEmptyArrays: true,
          },
        },
        { $match: isInternalUser('user') },
        {
          $group: {
            _id: '$userId',
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
          },
        },
      ],
      // Distinct non-staff users over the 7 days ending at the report window's end. Daily reports
      // only: the weekly formatter never reads it. No $limit, unlike the topUsers leaderboard.
      ...(isWeeklyReport
        ? {}
        : {
            weeklyActiveUsers: [
              {
                $match: {
                  datetime: { $gte: dayjs.utc(weekEndDate).subtract(7, 'days').toDate(), $lte: weekEndDate },
                },
              },
              { $group: { _id: '$userId' } },
              {
                $addFields: {
                  userObjectId: { $convert: { input: '$_id', to: 'objectId', onError: null } },
                },
              },
              {
                $lookup: {
                  from: 'users',
                  localField: 'userObjectId',
                  foreignField: '_id',
                  as: 'user',
                },
              },
              { $match: { $nor: [isInternalUser('user')] } },
              { $count: 'count' },
            ],
          }),
      // Model usage tracking - different for daily and weekly reports
      topModels: isWeeklyReport
        ? [
            {
              $match: {
                // Exclude failed completions - they write modelName: body?.model || 'unknown'
                // and would inflate every model's count plus create a spurious 'unknown' bucket.
                counterName: { $ne: AiEvents.COMPLETION_API_FAILED },
                'metadata.modelName': { $exists: true },
                datetime: { $gte: weekStartDate, $lte: weekEndDate },
              },
            },
            {
              $group: {
                _id: '$metadata.modelName',
                count: { $sum: 1 },
              },
            },
            { $sort: { count: -1 } },
            { $limit: 10 },
            {
              $lookup: {
                from: 'counterlogs',
                let: { modelName: '$_id' },
                pipeline: [
                  {
                    $match: {
                      $expr: {
                        $and: [
                          { $ne: ['$counterName', AiEvents.COMPLETION_API_FAILED] },
                          { $eq: ['$metadata.modelName', '$$modelName'] },
                          { $gte: ['$datetime', lastWeekStart] },
                          { $lte: ['$datetime', lastWeekEnd] },
                        ],
                      },
                    },
                  },
                  {
                    $group: {
                      _id: '$metadata.modelName',
                      count: { $sum: 1 },
                    },
                  },
                ],
                as: 'lastWeekData',
              },
            },
            {
              $lookup: {
                from: 'counterlogs',
                pipeline: [
                  {
                    $match: {
                      counterName: { $ne: AiEvents.COMPLETION_API_FAILED },
                      'metadata.modelName': { $exists: true },
                      datetime: {
                        $gte: lastWeekStart,
                        $lte: lastWeekEnd,
                      },
                    },
                  },
                  {
                    $group: {
                      _id: '$metadata.modelName',
                      count: { $sum: 1 },
                    },
                  },
                  { $sort: { count: -1 } },
                  { $limit: 10 },
                ],
                as: 'lastWeekTopModels',
              },
            },
            {
              $project: {
                modelName: '$_id',
                count: 1,
                rankChange: {
                  $let: {
                    vars: {
                      currentRank: { $add: [{ $indexOfArray: ['$ROOT.topModels._id', '$_id'] }, 1] },
                      lastWeekRank: {
                        $add: [
                          {
                            $indexOfArray: ['$lastWeekTopModels._id', '$_id'],
                          },
                          1,
                        ],
                      },
                    },
                    in: {
                      $switch: {
                        branches: [
                          {
                            case: { $eq: ['$$lastWeekRank', 0] },
                            then: 'new',
                          },
                          {
                            case: { $eq: ['$$currentRank', '$$lastWeekRank'] },
                            then: 'same',
                          },
                          {
                            case: { $gt: ['$$currentRank', '$$lastWeekRank'] },
                            then: 'down',
                          },
                          {
                            case: { $lt: ['$$currentRank', '$$lastWeekRank'] },
                            then: 'up',
                          },
                        ],
                        default: 'same',
                      },
                    },
                  },
                },
                lastWeekRank: {
                  $let: {
                    vars: {
                      rank: {
                        $add: [
                          {
                            $indexOfArray: ['$lastWeekTopModels._id', '$_id'],
                          },
                          1,
                        ],
                      },
                    },
                    in: {
                      $cond: {
                        if: { $eq: ['$$rank', 0] },
                        then: '>#10',
                        else: '$$rank',
                      },
                    },
                  },
                },
              },
            },
            { $limit: 3 },
          ]
        : [
            // Daily report version - simpler, no rank comparisons
            {
              $match: {
                // Exclude failed completions - see weekly facet above for rationale.
                counterName: { $ne: AiEvents.COMPLETION_API_FAILED },
                'metadata.modelName': { $exists: true },
                datetime: {
                  $gte: dayjs(weekEndDate).subtract(24, 'hours').toDate(),
                  $lte: weekEndDate,
                },
              },
            },
            {
              $group: {
                _id: '$metadata.modelName',
                count: { $sum: 1 },
              },
            },
            { $sort: { count: -1 } },
            { $limit: 5 },
            {
              $project: {
                modelName: '$_id',
                count: 1,
              },
            },
          ],
      // User activity tracking - different for daily and weekly reports
      topUsers: isWeeklyReport
        ? [
            {
              $match: {
                datetime: { $gte: weekStartDate, $lte: weekEndDate },
                userId: { $exists: true },
              },
            },
            {
              $addFields: {
                userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
              },
            },
            {
              $lookup: {
                from: 'users',
                localField: 'userObjectId',
                foreignField: '_id',
                as: 'userDetails',
              },
            },
            {
              $group: {
                _id: '$userId',
                interactions: { $sum: 1 },
                email: {
                  $first: {
                    $cond: [{ $gt: [{ $size: '$userDetails' }, 0] }, { $arrayElemAt: ['$userDetails.email', 0] }, null],
                  },
                },
              },
            },
            { $sort: { interactions: -1 } },
            { $limit: 20 },
            {
              $lookup: {
                from: 'counterlogs',
                pipeline: [
                  {
                    $match: {
                      datetime: {
                        $gte: lastWeekStart,
                        $lte: lastWeekEnd,
                      },
                      userId: { $exists: true },
                    },
                  },
                  {
                    $group: {
                      _id: '$userId',
                      interactions: { $sum: 1 },
                    },
                  },
                  { $sort: { interactions: -1 } },
                  { $limit: 20 },
                ],
                as: 'lastWeekTopUsers',
              },
            },
            {
              $project: {
                _id: 1,
                email: 1,
                interactions: 1,
                rankChange: {
                  $let: {
                    vars: {
                      currentRank: { $add: [{ $indexOfArray: ['$ROOT.topUsers._id', '$_id'] }, 1] },
                      lastWeekRank: {
                        $add: [
                          {
                            $indexOfArray: ['$lastWeekTopUsers._id', '$_id'],
                          },
                          1,
                        ],
                      },
                    },
                    in: {
                      $switch: {
                        branches: [
                          {
                            case: { $eq: ['$$lastWeekRank', 0] },
                            then: 'new',
                          },
                          {
                            case: { $eq: ['$$currentRank', '$$lastWeekRank'] },
                            then: 'same',
                          },
                          {
                            case: { $gt: ['$$currentRank', '$$lastWeekRank'] },
                            then: 'down',
                          },
                          {
                            case: { $lt: ['$$currentRank', '$$lastWeekRank'] },
                            then: 'up',
                          },
                        ],
                        default: 'same',
                      },
                    },
                  },
                },
                lastWeekRank: {
                  $let: {
                    vars: {
                      rank: {
                        $add: [
                          {
                            $indexOfArray: ['$lastWeekTopUsers._id', '$_id'],
                          },
                          1,
                        ],
                      },
                    },
                    in: {
                      $cond: {
                        if: { $eq: ['$$rank', 0] },
                        then: '>#20',
                        else: '$$rank',
                      },
                    },
                  },
                },
              },
            },
            { $limit: 3 },
          ]
        : [
            // Ranked by events, then credits (see rankDailyTopUsers). A user with no event in the
            // window is never a candidate, however much they spent.
            {
              $match: {
                datetime: { $gte: weekStartDate, $lte: weekEndDate },
                userId: { $exists: true },
              },
            },
            {
              $addFields: {
                userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
              },
            },
            {
              $lookup: {
                from: 'users',
                localField: 'userObjectId',
                foreignField: '_id',
                as: 'userDetails',
              },
            },
            // No preserveNullAndEmptyArrays on purpose: an id with no user document ('SYSTEM', or a
            // deleted account) is not a person and never belongs on the leaderboard.
            { $unwind: '$userDetails' },
            { $match: { $nor: [isInternalUser('userDetails')] } },
            {
              $group: {
                _id: '$userId',
                interactions: { $sum: 1 },
                email: { $first: { $ifNull: ['$userDetails.email', null] } },
                userCreatedAt: { $first: '$userDetails.createdAt' },
              },
            },
            {
              $project: {
                _id: 1,
                email: 1,
                interactions: 1,
                // Against the window's own end, so a re-rendered past date stays correct. Hours, not days: DST-safe.
                isNew: newAccountExpression('$userCreatedAt', weekEndDate),
              },
            },
            { $sort: { interactions: -1, _id: 1 } },
            { $limit: DAILY_TOP_USER_CANDIDATES },
          ],
      topOrganizations: [
        {
          $match: {
            datetime: { $gte: weekStartDate, $lte: weekEndDate },
            userOrganization: { $exists: true, $ne: null },
          },
        },
        {
          $group: {
            _id: '$userOrganization',
            events: { $sum: 1 },
          },
        },
        { $sort: { events: -1 } },
        { $limit: 10 },
        {
          $lookup: {
            from: 'counterlogs',
            pipeline: [
              {
                $match: {
                  datetime: {
                    $gte: lastWeekStart,
                    $lte: lastWeekEnd,
                  },
                  userOrganization: { $exists: true, $ne: null },
                },
              },
              {
                $group: {
                  _id: '$userOrganization',
                  events: { $sum: 1 },
                },
              },
              { $sort: { events: -1 } },
              { $limit: 10 },
            ],
            as: 'lastWeekTopOrgs',
          },
        },
        {
          $project: {
            name: '$_id',
            events: 1,
            rankChange: {
              $let: {
                vars: {
                  currentRank: { $add: [{ $indexOfArray: ['$ROOT.topOrganizations._id', '$_id'] }, 1] },
                  lastWeekRank: {
                    $add: [
                      {
                        $indexOfArray: ['$lastWeekTopOrgs._id', '$_id'],
                      },
                      1,
                    ],
                  },
                },
                in: {
                  $switch: {
                    branches: [
                      {
                        case: { $eq: ['$$lastWeekRank', 0] },
                        then: 'new',
                      },
                      {
                        case: { $eq: ['$$currentRank', '$$lastWeekRank'] },
                        then: 'same',
                      },
                      {
                        case: { $gt: ['$$currentRank', '$$lastWeekRank'] },
                        then: 'down',
                      },
                      {
                        case: { $lt: ['$$currentRank', '$$lastWeekRank'] },
                        then: 'up',
                      },
                    ],
                    default: 'same',
                  },
                },
              },
            },
            lastWeekRank: {
              $let: {
                vars: {
                  rank: {
                    $add: [
                      {
                        $indexOfArray: ['$lastWeekTopOrgs._id', '$_id'],
                      },
                      1,
                    ],
                  },
                },
                in: {
                  $cond: {
                    if: { $eq: ['$$rank', 0] },
                    then: '>#10',
                    else: '$$rank',
                  },
                },
              },
            },
          },
        },
        { $limit: 3 },
      ],
      // Usage breakdown by request surface (web/cli/desktop/mcp/api/agent/system) for the
      // current period. Reads `metadata.source` set by completion-emitting
      // events (Model Started, Completion API Completed/Failed). Events
      // without `metadata.source` (legacy or non-AI counters) are excluded so
      // the breakdown only reflects AI-traffic surfaces.
      usageBySource: [
        {
          $match: {
            datetime: { $gte: weekStartDate, $lte: weekEndDate },
            'metadata.source': { $exists: true },
          },
        },
        {
          $group: {
            _id: '$metadata.source',
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
      ],
      // Peak activity tracking for current week
      peakActivity: [
        {
          $match: {
            datetime: {
              $gte: weekStartDate,
              $lte: weekEndDate,
            },
          },
        },
        // Daily peaks
        {
          $group: {
            _id: {
              date: { $dateToString: { format: '%Y-%m-%d', date: '$datetime' } },
              dayOfWeek: { $dayOfWeek: '$datetime' },
            },
            totalEvents: { $sum: 1 },
          },
        },
        { $sort: { totalEvents: -1 } },
        { $limit: 1 },
        {
          $project: {
            _id: null,
            peakDay: {
              date: '$_id.date',
              dayOfWeek: '$_id.dayOfWeek',
              totalEvents: '$totalEvents',
            },
          },
        },
      ],
      // Peak hours for current week
      peakHours: [
        {
          $match: {
            datetime: {
              $gte: weekStartDate,
              $lte: weekEndDate,
            },
          },
        },
        {
          $group: {
            _id: {
              hour: { $hour: '$datetime' },
              date: { $dateToString: { format: '%Y-%m-%d', date: '$datetime' } },
            },
            events: { $sum: 1 },
          },
        },
        {
          $group: {
            _id: '$_id.hour',
            avgEvents: { $avg: '$events' },
          },
        },
        { $sort: { avgEvents: -1 } },
        { $limit: 1 },
        {
          $project: {
            _id: null,
            peakHour: {
              hour: '$_id',
              avgEvents: '$avgEvents',
            },
          },
        },
      ],
      // Last week's peak activity
      lastWeekPeakDay: [
        {
          $match: {
            datetime: {
              $gte: lastWeekStart,
              $lte: lastWeekEnd,
            },
          },
        },
        {
          $group: {
            _id: {
              date: { $dateToString: { format: '%Y-%m-%d', date: '$datetime' } },
              dayOfWeek: { $dayOfWeek: '$datetime' },
            },
            totalEvents: { $sum: 1 },
          },
        },
        { $sort: { totalEvents: -1 } },
        { $limit: 1 },
      ],
      // Last week's peak hours
      lastWeekPeakHours: [
        {
          $match: {
            datetime: {
              $gte: lastWeekStart,
              $lte: lastWeekEnd,
            },
          },
        },
        {
          $group: {
            _id: {
              hour: { $hour: '$datetime' },
              date: { $dateToString: { format: '%Y-%m-%d', date: '$datetime' } },
            },
            events: { $sum: 1 },
          },
        },
        {
          $group: {
            _id: '$_id.hour',
            avgEvents: { $avg: '$events' },
          },
        },
        { $sort: { avgEvents: -1 } },
        { $limit: 1 },
      ],
    };

    // Add monthly metrics only for weekly reports
    if (isWeeklyReport) {
      facetStages.thisMonth = [
        {
          $match: {
            datetime: {
              $gte: monthStart,
              $lte: monthEnd,
            },
            ...(weekSpanMs !== null && { $expr: sameElapsedSpanExpression(monthStart, weekSpanMs) }),
          },
        },
        {
          $group: {
            _id: '$counterName',
            count: { $sum: 1 },
          },
        },
      ];

      facetStages.lastMonth = [
        {
          $match: {
            datetime: {
              $gte: lastMonthStart,
              $lte: lastMonthEnd,
            },
            ...(weekSpanMs !== null && { $expr: sameElapsedSpanExpression(lastMonthStart, weekSpanMs) }),
          },
        },
        {
          $group: {
            _id: '$counterName',
            count: { $sum: 1 },
          },
        },
      ];
    }

    if (privacySubjectLimit !== undefined) {
      if (
        !Number.isSafeInteger(privacySubjectLimit) ||
        privacySubjectLimit < 1 ||
        privacySubjectLimit > ACTIVITY_INSIGHTS_MAX_SUBJECTS
      )
        throw new Error('Invalid activity report subject limit');
      const ranges: Record<string, unknown>[] = [
        { datetime: { $gte: weekStartDate, $lte: weekEndDate } },
        { datetime: { $gte: lastWeekStart, $lte: lastWeekEnd } },
        {
          datetime: {
            $gte: dayjs
              .utc(startDate ?? date)
              .startOf('day')
              .toDate(),
            $lte: dayjs.utc(date).endOf('day').toDate(),
          },
        },
      ];
      if (isWeeklyReport) {
        ranges.push(
          {
            datetime: { $gte: monthStart, $lte: monthEnd },
            ...(weekSpanMs !== null && { $expr: sameElapsedSpanExpression(monthStart, weekSpanMs) }),
          },
          {
            datetime: { $gte: lastMonthStart, $lte: lastMonthEnd },
            ...(weekSpanMs !== null && { $expr: sameElapsedSpanExpression(lastMonthStart, weekSpanMs) }),
          }
        );
      } else
        ranges.push({ datetime: { $gte: dayjs.utc(weekEndDate).subtract(7, 'days').toDate(), $lte: weekEndDate } });
      facetStages.privacySubjects = [
        {
          $match: {
            $or: ranges,
            userId: {
              $regex: ACTIVITY_INSIGHTS_PERSON_ID_PATTERN,
              $ne: ACTIVITY_INSIGHTS_DELETED_SUBJECT_ID,
            },
          },
        },
        { $group: { _id: { $toLower: '$userId' } } },
        { $limit: privacySubjectLimit + 1 },
      ];
    }
    // A leading $facet cannot use an index. These bounds must cover every facet window; the upper one
    // is the end of the UTC day, not weekEndDate, because privacySubjects reads past a window clipped to now.
    const pipeline = [
      {
        $match: {
          datetime: { $gte: lastMonthStart ?? lastWeekStart, $lte: dayjs.utc(date).endOf('day').toDate() },
        },
      },
      { $facet: facetStages },
    ];
    const result =
      privacySubjectLimit === undefined
        ? await this.model.aggregate(pipeline)
        : await this.model.aggregate(pipeline, { maxTimeMS: ACTIVITY_INSIGHTS_METRICS_MAX_TIME_MS });

    // Process the results to match the expected format (similar to the original $project stage)
    if (result && result.length > 0) {
      const facetData = result[0];
      if (
        privacySubjectLimit !== undefined &&
        (!Array.isArray(facetData.privacySubjects) || facetData.privacySubjects.length > privacySubjectLimit)
      )
        throw new Error('Activity report subject provenance exceeds its limit');
      const topUsers: TopUserResult[] = isWeeklyReport
        ? facetData.topUsers || []
        : await this.rankDailyTopUsers(facetData.topUsers ?? [], weekStartDate, weekEndDate);

      // Apply the same transformations as the original $project stage
      const processedResult = [
        {
          ...(privacySubjectLimit !== undefined && {
            privacySubjectIds: facetData.privacySubjects.map((row: { _id: unknown }) => {
              if (typeof row._id !== 'string' || !row._id)
                throw new Error('Activity report subject provenance is incomplete');
              return row._id;
            }),
          }),
          thisWeek: facetData.thisWeek || [],
          lastWeek: facetData.lastWeek || [],
          thisMonth: facetData.thisMonth || [],
          lastMonth: facetData.lastMonth || [],
          allUsers: facetData.allUsers || [],
          internalUsers: facetData.internalUsers || [],
          weeklyActiveUsers: facetData.weeklyActiveUsers || [],
          topUsers,
          topModels: facetData.topModels || [],
          topOrganizations: facetData.topOrganizations || [],
          peakDay:
            facetData.peakActivity && facetData.peakActivity[0]
              ? {
                  date: facetData.peakActivity[0].peakDay?.date || '',
                  totalEvents: facetData.peakActivity[0].peakDay?.totalEvents || 0,
                }
              : undefined,
          peakTime:
            facetData.peakHours && facetData.peakHours[0]
              ? {
                  hour: facetData.peakHours[0].peakHour?.hour || 0,
                  avgEvents: facetData.peakHours[0].peakHour?.avgEvents || 0,
                }
              : undefined,
          lastWeekPeakDay:
            facetData.lastWeekPeakDay && facetData.lastWeekPeakDay[0]
              ? {
                  date: facetData.lastWeekPeakDay[0]._id?.date || '',
                  totalEvents: facetData.lastWeekPeakDay[0].totalEvents || 0,
                }
              : undefined,
          lastWeekPeakTime:
            facetData.lastWeekPeakHours && facetData.lastWeekPeakHours[0]
              ? {
                  hour: facetData.lastWeekPeakHours[0]._id || 0,
                  avgEvents: facetData.lastWeekPeakHours[0].avgEvents || 0,
                }
              : undefined,
          usageBySource: facetData.usageBySource || [],
          hasData: facetData.thisWeek && facetData.thisWeek.length > 0,
        },
      ];

      return processedResult;
    }

    return result;
  }

  async findRecentByUserIdAndCounterNamesAndHasMetadata(
    userId: string,
    counterNames: string[]
  ): Promise<ICounterLogDocument[]> {
    const result = await this.model
      .find({
        userId,
        metadata: { $exists: true },
        counterName: { $in: counterNames },
      })
      .sort({ createdAt: -1 })
      .limit(10);

    return result;
  }
}

const CounterLogSchema = new mongoose.Schema<ICounterLog>(
  {
    userId: { type: String, required: true },
    userName: { type: String, required: true },
    userTags: { type: [String], default: [] },
    userLevel: { type: String, required: true },
    userOrganization: { type: String, default: '' },
    counterName: { type: String, required: true },
    counterTags: { type: [String], default: [] },
    counterValue: { type: Number, required: true },
    datetime: { type: Date, required: true },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  {
    timestamps: true,
    statics: {
      findRecentByUserIdAndHasMetadata: async function (userId: string): Promise<ICounterLog[]> {
        const result = await this.find({ userId, metadata: { $exists: true } })
          .sort({ createdAt: -1 })
          .limit(10);

        return result;
      },
      findAllWithUserByDate: async function (date: string): Promise<(ICounterLog & { user: IUserDocument })[]> {
        const pipeline = [
          {
            $match: {
              datetime: {
                $gte: new Date(date),
                $lt: new Date(new Date(date).setDate(new Date(date).getDate() + 1)),
              },
            },
          },
          {
            $addFields: {
              userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
            },
          },
          {
            $lookup: {
              from: 'users',
              localField: 'userObjectId',
              foreignField: '_id',
              as: 'user',
            },
          },
          {
            $unwind: {
              path: '$user',
              preserveNullAndEmptyArrays: true,
            },
          },
        ];

        const result = this.aggregate(pipeline);
        return result;
      },
      findAllWithUserByDateRange: async function (
        startDate: string,
        endDate: string
      ): Promise<(ICounterLog & { user: IUserDocument })[]> {
        const start = dayjs(startDate).startOf('day').toDate();
        const end = dayjs(endDate).endOf('day').toDate();

        const pipeline = [
          {
            $match: {
              datetime: {
                $gte: start,
                $lte: end,
              },
            },
          },
          {
            $addFields: {
              userObjectId: { $convert: { input: '$userId', to: 'objectId', onError: null } },
            },
          },
          {
            $lookup: {
              from: 'users',
              localField: 'userObjectId',
              foreignField: '_id',
              as: 'user',
            },
          },
          {
            $unwind: {
              path: '$user',
              preserveNullAndEmptyArrays: true,
            },
          },
        ];

        return this.aggregate(pipeline);
      },
      findRecentByUserIdAndCounterNamesAndHasMetadata: async function (
        userId: string,
        counterNames: string[]
      ): Promise<ICounterLog[]> {
        const result = await this.find({
          userId,
          metadata: { $exists: true },
          counterName: { $in: counterNames },
        })
          .sort({ createdAt: -1 })
          .limit(10);

        return result;
      },
    },
  }
);

// Add indexes for query optimization
// Main compound index for filtering and sorting
CounterLogSchema.index({ datetime: 1, counterName: 1, userOrganization: 1 });

// Additional index for organization-based queries
CounterLogSchema.index({ userOrganization: 1 });

// Index for time-series analysis
CounterLogSchema.index({ datetime: 1 });

// Index for user activity analysis
CounterLogSchema.index({ userId: 1, datetime: 1, counterName: 1 });

// A user's recent activity (findRecentByUserIdAndHasMetadata) sorts by createdAt, not datetime,
// which callers can set; without this the read sorts every log the user has in memory.
CounterLogSchema.index({ userId: 1, createdAt: -1 });

// Add compound index for the specific aggregation (optimizes common aggregation queries)
CounterLogSchema.index({ datetime: 1, counterName: 1, userId: 1 }, { background: true });

// Optimized indexes for report generation
// Model usage metrics
CounterLogSchema.index({
  datetime: 1,
  counterName: 1,
  'metadata.modelName': 1,
});

// Source-breakdown queries for `usageBySource` facet in `metricsByDate`
CounterLogSchema.index({
  datetime: 1,
  'metadata.source': 1,
});

// Report activity metrics
CounterLogSchema.index({
  datetime: 1,
  counterName: 1,
  'metadata.reportId': 1,
  'metadata.title': 1,
});

// User activity and value metrics
CounterLogSchema.index({
  datetime: 1,
  userId: 1,
  counterValue: 1,
});

// Organization activity metrics
CounterLogSchema.index({
  datetime: 1,
  userOrganization: 1,
  counterValue: 1,
});

export const CounterLog =
  (mongoose.models.CounterLog as unknown as ICounterLogModel) ??
  mongoose.model<ICounterLog, ICounterLogModel>('CounterLog', CounterLogSchema);
export default CounterLog;

export const counterLogRepository = new CounterLogRepository(CounterLog);
