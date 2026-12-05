// A pull request's CI and conflict state a wait already heard when it was made, so a re-made wait
// doesn't wake on what woke the one before it. Orca Cloud tells a newly made wait the pull
// request's current state again, under the key the earlier wait got it with.
import type { Automation } from './automations/automation-definition'
import type { AutomationRun } from './automations/history/automation-run'
import type { AutomationRunEvent } from './automation-event-triggers'
import { PR_STATE_EVENT_KINDS } from './automation-github-triggers'

const HEARD_KINDS: readonly string[] = [...PR_STATE_EVENT_KINDS, 'ci_failed']

function isPrState(event: Pick<AutomationRunEvent, 'source' | 'event'>): boolean {
  return event.source === 'github' && HEARD_KINDS.includes(event.event)
}

// A long-watched pull request's keys, newest kept; older ones are past the cloud's resend.
const MAX_HEARD = 50

/** The pull requests the automation follows the CI or conflict state of, by subject. */
function prSubjects(automation: Pick<Automation, 'on'>): string[] {
  return (automation.on ?? []).flatMap((rule) =>
    isPrState(rule) && 'subject' in rule && rule.subject ? [rule.subject.toLowerCase()] : []
  )
}

/** The keys of the CI and conflict events the bot's other waits on the same pull request heard:
 *  what each started a run on (one refused, missed or not yet started never woke the bot), and
 *  what each had already heard when it was made, since the wait before it is deleted once its run
 *  ends. */
export function heardPrState(
  wait: Pick<Automation, 'bot' | 'on' | 'once'>,
  automations: readonly Pick<Automation, 'id' | 'bot' | 'on' | 'once'>[],
  runs: readonly Pick<AutomationRun, 'automationId' | 'event' | 'status' | 'dispatchedAt'>[]
): string[] {
  const botId = wait.bot?.botId
  const subjects = new Set(prSubjects(wait))
  if (!wait.once || !botId || subjects.size === 0) {
    return []
  }
  const waits = automations.filter(
    (entry) =>
      entry.once &&
      entry.bot?.botId === botId &&
      prSubjects(entry).some((subject) => subjects.has(subject))
  )
  const ids = new Set(waits.map(({ id }) => id))
  // Dispatched, even if it failed later, or completed (an in-turn run never dispatches).
  const started = runs.flatMap(({ automationId, event, status, dispatchedAt }) =>
    ids.has(automationId) &&
    (dispatchedAt !== null || status === 'completed') &&
    event &&
    isPrState(event) &&
    subjects.has(event.subject?.toLowerCase() ?? '')
      ? [event.key]
      : []
  )
  const inherited = waits.flatMap((entry) => entry.once?.heard ?? [])
  return [...new Set([...inherited, ...started])].slice(-MAX_HEARD)
}

/** The event is pull request state the wait had already heard when it was made. */
export function alreadyHeard(
  automation: Pick<Automation, 'once'>,
  event: Pick<AutomationRunEvent, 'source' | 'event' | 'key'>
): boolean {
  return isPrState(event) && (automation.once?.heard?.includes(event.key) ?? false)
}
