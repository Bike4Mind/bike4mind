import { ModalModel } from '@bike4mind/database';
import { modalImageAppUrl } from '@client/server/tools/modalImageUrls';
import { usableObjectIds } from '@bike4mind/db-core';
import { ApiKeyScope, BadRequestError, EMAIL_CAMPAIGNS_READ, IModalDocument } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { assertDateInRange } from '@server/utils/dateParam';
import { escapeHtml } from '@bike4mind/server-utils/utils/mailer/emailHelpers';
import { renderAndSanitize } from '@server/utils/marketingReportRenderer';
import { MODAL_SAFE_DEFAULT_KEY } from '@bike4mind/services';
import { z } from 'zod';

const sinceParam = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional();

/**
 * Fetches recent What's New modals and renders them as HTML for email content
 *
 * Query params:
 * - days: number of days to look back (default: 7)
 * - since: ISO date or timestamp with a timezone, exclusive against createdAt.
 *   With an explicit days, the later bound wins.
 * - ids: comma-separated list of specific modal IDs to fetch (overrides days and since)
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).get(async (req, res) => {
  const { days = '7', ids, limit: limitParam = '1' } = req.query as { days?: string; ids?: string; limit?: string };

  // Look for modals with whats-new related tags
  const whatsNewTags = ['whatsnew', 'whatsNew', 'whats-new', 'whats_new', 'WhatsNew', 'WHATSNEW', 'WHATS_NEW'];

  let modals;

  if (ids) {
    // Fetch specific modals by ID
    // One uncastable id rejects the whole $in; drop (and log) it rather than fail the request.
    const modalIds = usableObjectIds(
      ids
        .split(',')
        .map(id => id.trim())
        .filter(Boolean),
      'whats-new-content',
      req.logger
    );
    modals = await ModalModel.find({
      _id: { $in: modalIds },
      tags: { $in: whatsNewTags },
      enabled: true,
    })
      .sort({ priority: -1, createdAt: -1 })
      .lean();
  } else {
    // Fetch modals from the last N days
    const daysExplicit = Boolean(req.query.days);
    const daysAgo = parseInt(days, 10);
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - daysAgo);
    // Assert the constructed date rather than the parsed number: setDate overflows to an
    // Invalid Date for NaN and for a magnitude past the Date range in EITHER direction, so
    // there is no single sane bound to clamp to.
    assertDateInRange('days', startDate);

    const since = sinceParam.safeParse(req.query.since);
    if (!since.success) {
      throw new BadRequestError('Invalid since: must be an ISO date or a timestamp with a timezone');
    }

    const sinceDate = since.data === undefined ? undefined : assertDateInRange('since', new Date(since.data));
    let createdAt: { $gte: Date } | { $gt: Date } = { $gte: startDate };
    if (sinceDate && (!daysExplicit || sinceDate >= startDate)) {
      createdAt = { $gt: sinceDate };
    }

    const queryLimit = limitParam ? parseInt(limitParam, 10) : 20;
    modals = await ModalModel.find({
      tags: { $in: whatsNewTags },
      enabled: true,
      createdAt,
    })
      .sort({ priority: -1, createdAt: -1 })
      .limit(queryLimit)
      .lean();
  }

  // Exclude internal-only modals (variants map present but no 'customer' key).
  // This endpoint reads top-level fields directly with no leak guard; an
  // internal-only modal has internal text at top-level and must not appear
  // in customer-facing email content.
  const customerModals = modals.filter((modal: IModalDocument) => {
    const v = modal.variants;
    return !v || MODAL_SAFE_DEFAULT_KEY in v;
  });

  if (customerModals.length === 0) {
    return res.json({
      html: '<p>No new updates this period.</p>',
      count: 0,
      modals: [],
    });
  }

  // Render modals as HTML
  const htmlParts = customerModals.map((modal: IModalDocument) => {
    let html = '<div style="margin-bottom: 24px; padding-bottom: 24px; border-bottom: 1px solid #eee;">';

    if (modal.title) {
      // Title is plain text, escape it
      html += `<h3 style="margin: 0 0 8px 0; color: #333;">${escapeHtml(modal.title)}</h3>`;
    }

    if (modal.subtitle) {
      // Subtitle is plain text, escape it
      html += `<p style="margin: 0 0 12px 0; color: #666; font-style: italic;">${escapeHtml(modal.subtitle)}</p>`;
    }

    if (modal.imageUrl) {
      html += `<img src="${escapeHtml(modalImageAppUrl(modal.imageUrl))}" alt="${escapeHtml(modal.title || '')}" style="max-width: 100%; height: auto; margin-bottom: 12px; border-radius: 8px;" />`;
    }

    if (modal.description) {
      // Description is Markdown; render + sanitize (marked passes raw HTML through).
      const descriptionHtml = renderAndSanitize(modal.description);
      html += `<div style="margin: 0; color: #444; line-height: 1.6;">${descriptionHtml}</div>`;
    }

    if (modal.textMessage) {
      // textMessage is Markdown; render + sanitize (marked passes raw HTML through).
      const textMessageHtml = renderAndSanitize(modal.textMessage);
      html += `<div style="margin: 12px 0 0 0; color: #444; line-height: 1.6;">${textMessageHtml}</div>`;
    }

    html += '</div>';
    return html;
  });

  const fullHtml = htmlParts.join('\n');

  return res.json({
    html: fullHtml,
    count: customerModals.length,
    modals: customerModals.map((m: IModalDocument) => ({
      id: m.id,
      title: m.title,
      subtitle: m.subtitle,
      createdAt: m.createdAt,
    })),
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
