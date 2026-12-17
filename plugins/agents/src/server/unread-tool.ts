import { z } from 'zod'
import { agentTool, type AgentTool } from './tools.ts'

/** Claude's tool for calling the user's attention to its worktree. */
export const unreadTool = (markUnread: (sessionId: string) => void): AgentTool =>
  agentTool({
    name: 'mark_unread',
    description:
      "Calls the user's attention to the current worktree: marks this session unread, which puts the unread dot on the worktree in Gouda's sidebar until they open the session. " +
      'Use it when something here needs them, such as work ready for them to look at or a question only they can answer, and they may be looking elsewhere. ' +
      "Say what you want them to see in your reply, as that's what they'll read when they open the session.",
    input: z.object({}),
    risk: 'write',
    row: () => ({ verb: 'marked', subject: 'worktree unread', action: 'mark' }),
    handler: (_input, { sessionId }) => {
      markUnread(sessionId)
      return 'Marked unread. The worktree shows the unread dot until the user opens this session.'
    },
  })
