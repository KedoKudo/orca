// A pull request's CI and conflict state a re-made wait's run already woke on, so the wait it makes
// doesn't wake on it again. Orca Cloud tells a newly made wait the pull request's current state,
// under the key the earlier wait got it with; its keys repeat only once nothing follows the pull
// request, and a wait made from the run's own turn means the earlier wait still follows it.
import type { Automation } from './automations/automation-definition'
import type { AutomationRunEvent } from './automation-event-triggers'
import { PR_STATE_EVENT_KINDS } from './automation-github-triggers'

const HEARD_KINDS: readonly string[] = [...PR_STATE_EVENT_KINDS, 'ci_failed']
// A long-watched pull request's newest; older ones are past the cloud's resend.
const MAX_HEARD = 50

type PrStateEvent = Pick<AutomationRunEvent, 'source' | 'event' | 'key' | 'subject' | 'text'>

export function isPrStateEvent(event: Pick<AutomationRunEvent, 'source' | 'event'>): boolean {
  return event.source === 'github' && HEARD_KINDS.includes(event.event)
}

/** The pull requests the automation follows the CI or conflict state of, by subject. */
export function prStateSubjects(automation: Pick<Automation, 'on'>): Set<string> {
  return new Set(
    (automation.on ?? []).flatMap((rule) =>
      isPrStateEvent(rule) && 'subject' in rule && rule.subject ? [rule.subject.toLowerCase()] : []
    )
  )
}

/** What the event told: its kind, pull request and key, and for ci_finished the result its text
 *  ends with, so a key the cloud reuses for another result never matches. */
function heardOf(event: PrStateEvent): string {
  const result =
    event.event === 'ci_finished' ? (/\[result=(\w+)\]\s*$/.exec(event.text ?? '')?.[1] ?? '') : ''
  return [event.event, event.subject?.toLowerCase() ?? '', event.key, result].join(' ')
}

/** What a wait made from a run's own turn has already heard: the run's event, and what the wait
 *  that ran it had heard; nothing when the event isn't the new wait's pull request state. */
export function continuedHeard(
  wait: Pick<Automation, 'on' | 'once'>,
  ran: Pick<Automation, 'once'>,
  event: PrStateEvent
): string[] {
  if (
    !wait.once ||
    !isPrStateEvent(event) ||
    !prStateSubjects(wait).has(event.subject?.toLowerCase() ?? '')
  ) {
    return []
  }
  return [...new Set([...(ran.once?.heard ?? []), heardOf(event)])].slice(-MAX_HEARD)
}

/** The event is pull request state the wait had already heard when it was made. */
export function alreadyHeard(automation: Pick<Automation, 'once'>, event: PrStateEvent): boolean {
  return isPrStateEvent(event) && (automation.once?.heard?.includes(heardOf(event)) ?? false)
}
