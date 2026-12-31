import { dataLakeResearchConfigRepository } from '@bike4mind/database/models/ai/DataLakeResearchConfigModel';
import { researchTaskRepository } from '@bike4mind/database/models/ai/ResearchTaskModel';
import { sessionAgentConfigRepository } from '@bike4mind/database/models/ai/SessionAgentConfigModel';

/** The schedules pauseDepartedMemberSchedules pauses. Spread into the `db` of every path that ends a membership. */
export const departedMemberSchedulesDb = Object.freeze({
  dataLakeResearchConfigs: dataLakeResearchConfigRepository,
  researchTasks: researchTaskRepository,
  sessionAgentConfigs: sessionAgentConfigRepository,
});
