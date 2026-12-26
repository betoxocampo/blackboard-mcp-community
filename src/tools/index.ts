import { registerReports } from '../reports/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isAcademicProfile } from '../config.js';
import { registerCourseTools } from './courses.js';
import { registerContentTools } from './content.js';
import { registerFileTools } from './files.js';
import { registerGradeTools } from './grades.js';
import { registerDeadlineTools } from './deadlines.js';
import { registerCommsTools } from './comms.js';
import { registerMessageTools } from './messages.js';
import { registerDailyTools } from './daily.js';
import { registerActions } from './actions.js';
import { registerRawTools } from './raw.js';

export function registerAllTools(server: McpServer): void {
  const restricted = isAcademicProfile();
  registerCourseTools(server);
  registerContentTools(server);
  registerFileTools(server);
  registerGradeTools(server, restricted);
  registerDeadlineTools(server);
  registerCommsTools(server);
  registerMessageTools(server);
  registerDailyTools(server);
  registerReports(server);
  if (restricted) registerActions(server);
  else registerRawTools(server);
}

export * from './helpers.js';
