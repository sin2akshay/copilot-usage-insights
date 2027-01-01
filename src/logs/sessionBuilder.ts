import * as path from 'node:path';

import type { ChatSession } from '../core/models';
import { parseCopilotSessionFile } from './copilotSession';
import { discoverCopilotSessions, discoverLogs, resolveWorkspaceName } from './discovery';
import { parseLogFile } from './parser';
import { SessionCache } from './cache';

export async function buildSessions(
  cache: SessionCache,
  lookbackDays: number,
  includeInsiders: boolean,
): Promise<ChatSession[]> {
  const agentLogs = await discoverCopilotSessions(lookbackDays);
  const agentSessionIds = new Set(agentLogs.map(log => path.basename(path.dirname(log.filePath))));
  // VS Code can also write a debug log for a Copilot CLI session. Count each session once.
  const debugLogs = (await discoverLogs(lookbackDays, includeInsiders))
    .filter(log => !agentSessionIds.has(path.basename(path.dirname(log.filePath))));
  const logs = [...agentLogs, ...debugLogs];
  const sessions: ChatSession[] = [];

  for (const log of logs) {
    let session = cache.get(log.filePath, log.mtime);
    if (!session) {
      try {
        session = log.editor === 'copilot-agent'
          ? await parseCopilotSessionFile(log.filePath)
          : await parseLogFile(log.filePath);
      } catch {
        session = null;
      }
      if (!session) { continue; }
    }

    const enriched: ChatSession = {
      ...session,
      editor: log.editor,
      workspaceName: log.editor === 'copilot-agent'
        ? session.workspaceName
        : await resolveWorkspaceName(log.workspaceRoot, log.workspaceFolder),
    };
    cache.set(log.filePath, log.mtime, enriched);
    sessions.push(enriched);
  }

  await cache.flush();
  return sessions.sort((left, right) => right.lastTurnAt - left.lastTurnAt);
}