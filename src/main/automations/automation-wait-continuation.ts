// A wait made from inside the run its bot's last wait on that pull request started: what that run
// woke on is already heard. Only the run's own turn counts, read from its chat, so another chat, a
// later message in the same chat, or a run its chat never took makes a wait that hears it all.
import type { Automation } from '../../shared/automations/automation-definition'
import type { ReadonlyAutomationRun } from '../../shared/automations/history/automation-run'
import type { AgentJournalSnapshot } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionSendResult } from '../../shared/agent-session/agent-session-wire'
import { isRunningAgentJournalTurn } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { continuedHeard, isPrStateEvent, prStateSubjects } from '../../shared/automation-wait-heard'
import { automationRunOperationId } from './launch/automation-run-operation'
import { resolveChatAutomationRun } from './observation/automation-chat-run-observation'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'

/** The chat reads that find a run's prompt and the turn that took it. */
export type AutomationRunChatReads = {
  automationRun: (
    sessionId: string,
    messageId: string,
    inputIds: readonly string[]
  ) => Promise<AgentJournalSnapshot>
  queuedSendAnswer: (sessionId: string, messageId: string) => Promise<AgentSessionSendResult | null>
}

/** A turn still running took the prompt: opened by it, or steered into it. */
export function runningTurnTook(
  snapshot: AgentJournalSnapshot,
  messageId: string,
  queued: AgentSessionSendResult | null
): boolean {
  const { submission, turnItem } = resolveChatAutomationRun(snapshot, messageId, '', queued)
  if (!submission || submission.dispatchState !== 'accepted') {
    return false
  }
  const joined = submission.answeredInTurn?.turnItemId
  const turn = turnItem ?? snapshot.items.find((item) => item.itemId === joined)
  return isRunningAgentJournalTurn(turn?.body)
}

/** What a wait made now in `callerSessionId` has already heard, when that chat's running turn is
 *  the run its bot's last wait on the pull request started; empty otherwise. */
export async function heardFromCallerTurn(
  deps: {
    automations: readonly Automation[]
    runs: (automationIds: readonly string[]) => Map<string, readonly ReadonlyAutomationRun[]>
    chat: AutomationRunChatReads
  },
  callerSessionId: string | undefined,
  wait: Pick<Automation, 'bot' | 'on' | 'once'>
): Promise<string[]> {
  const subjects = prStateSubjects(wait)
  if (!callerSessionId || !wait.once || !wait.bot || subjects.size === 0) {
    return []
  }
  const waits = new Map(
    deps.automations
      .filter((entry) => entry.once && entry.bot?.botId === wait.bot?.botId)
      .map((entry) => [entry.id, entry])
  )
  if (waits.size === 0) {
    return []
  }
  const ran = [...deps.runs([...waits.keys()]).values()]
    .flat()
    .filter(
      (run) =>
        // Not by its chat: the turn can make the wait before the run records where it went.
        run.trigger === 'event' &&
        run.event !== undefined &&
        isPrStateEvent(run.event) &&
        subjects.has(run.event.subject?.toLowerCase() ?? '')
    )
    .sort((a, b) => b.createdAt - a.createdAt)
  for (const run of ran) {
    const messageId = automationRunOperationId(run, 'run-message')
    const [snapshot, queued] = await Promise.all([
      deps.chat.automationRun(callerSessionId, messageId, [messageId]),
      deps.chat.queuedSendAnswer(callerSessionId, messageId)
    ])
    const from = waits.get(run.automationId)
    if (from && run.event && runningTurnTook(snapshot, messageId, queued)) {
      return continuedHeard(wait, from, run.event)
    }
  }
  return []
}

/** heardFromCallerTurn on this host's automations and chats; a chat host that can't open hears
 *  nothing, so the wait wakes as it always did. */
export async function heardFromCaller(
  runtime: Pick<
    OrcaRuntimeService,
    | 'ensureStructuredAgentSessionHost'
    | 'listAutomationsForScope'
    | 'listAutomationRunsByAutomation'
  >,
  callerSessionId: string | undefined,
  wait: Pick<Automation, 'bot' | 'on' | 'once'>
): Promise<string[]> {
  if (!callerSessionId || !wait.once || !wait.bot || prStateSubjects(wait).size === 0) {
    return []
  }
  await runtime.ensureStructuredAgentSessionHost().catch(() => undefined)
  const chat = getStructuredAgentSessionHost()
  if (!chat) {
    return []
  }
  return await heardFromCallerTurn(
    {
      automations: runtime.listAutomationsForScope().automations,
      runs: (ids) => runtime.listAutomationRunsByAutomation(ids),
      chat
    },
    callerSessionId,
    wait
  )
}
