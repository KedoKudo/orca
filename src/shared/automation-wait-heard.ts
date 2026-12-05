// A pull request's CI and conflict state a re-made wait's chat already heard, so the wait it makes
// doesn't wake on it again. Orca Cloud tells a newly made wait the pull request's current state,
// under the key the earlier wait got it with. Its keys repeat for new state only once nothing follows
// the pull request, so only state heard by a wait that has followed it without a break is carried.
import type { Automation } from './automations/automation-definition'
import type { AutomationBotTarget } from './automation-bot-target'
import type { AutomationRunEvent } from './automation-event-triggers'
import { PR_STATE_EVENT_KINDS } from './automation-github-triggers'

const HEARD_KINDS: readonly string[] = [...PR_STATE_EVENT_KINDS, 'ci_failed']
// The newest, in the order they were heard; one evicted past this can wake a wait again.
const MAX_HEARD = 50

type PrStateEvent = Pick<AutomationRunEvent, 'source' | 'event' | 'key' | 'subject' | 'text'>

export function isPrStateEvent(event: Pick<AutomationRunEvent, 'source' | 'event'>): boolean {
  return event.source === 'github' && HEARD_KINDS.includes(event.event)
}

/** The pull requests the automation follows the CI or conflict state of, by subject. */
export function prStateSubjects(automation: Pick<Automation, 'on'>): Set<string> {
  return new Set([...prStateFollows(automation)].map((follow) => follow.split(' ')[1]))
}

/** Each CI or conflict rule it follows, as its kind and subject. */
function prStateFollows(automation: Pick<Automation, 'on'>): Set<string> {
  return new Set(
    (automation.on ?? []).flatMap((rule) =>
      isPrStateEvent(rule) && 'subject' in rule && rule.subject
        ? [`${rule.event} ${rule.subject.toLowerCase()}`]
        : []
    )
  )
}

/** Where its runs go and whom they act for, so a chat that heard state is the one its wait tells. */
function recipientOf(bot: AutomationBotTarget | undefined): string {
  if (!bot) {
    return ''
  }
  const { resultsTo } = bot
  const results =
    typeof resultsTo === 'string'
      ? resultsTo
      : ['channel' in resultsTo ? resultsTo.channel : resultsTo.linearIssue, resultsTo.ref ?? '']
  return JSON.stringify([
    bot.botId,
    bot.runsIn,
    bot.chat?.sessionId ?? '',
    bot.chat?.toConversation ?? false,
    results,
    bot.home ?? ''
  ])
}

export function sameRecipient(
  a: AutomationBotTarget | undefined,
  b: AutomationBotTarget | undefined
): boolean {
  return recipientOf(a) === recipientOf(b)
}

/** An edit that stops it following as it did: resumed after a pause, moved to another chat or
 *  person, or onto other CI or conflict rules. What it heard before no longer holds. */
export function breaksFollow(
  current: Pick<Automation, 'enabled' | 'bot' | 'on'>,
  next: Pick<Automation, 'enabled' | 'bot' | 'on'>
): boolean {
  const before = prStateFollows(current)
  const after = prStateFollows(next)
  return (
    (current.enabled === false && next.enabled) ||
    !sameRecipient(current.bot, next.bot) ||
    before.size !== after.size ||
    [...after].some((follow) => !before.has(follow))
  )
}

/** Since when it has followed its pull requests without a break. */
export function followsSince(automation: Pick<Automation, 'once' | 'createdAt'>): number {
  return automation.once?.since ?? automation.createdAt
}

/** What the event told: its kind, pull request and key, and for ci_finished the result its text
 *  ends with, so a key the cloud reuses for another result never matches. */
function heardOf(event: PrStateEvent): string {
  const result =
    event.event === 'ci_finished' ? (/\[result=(\w+)\]\s*$/.exec(event.text ?? '')?.[1] ?? '') : ''
  return [event.event, event.subject?.toLowerCase() ?? '', event.key, result].join(' ')
}

/** What a wait made from a run's own turn has already heard: what the wait that ran it had heard,
 *  and the run's event when it is pull request state; only for the new wait's pull requests. */
export function continuedHeard(
  wait: Pick<Automation, 'on'>,
  ran: Pick<Automation, 'once'>,
  event: PrStateEvent | undefined
): string[] {
  const subjects = prStateSubjects(wait)
  const carried = (ran.once?.heard ?? []).filter((heard) => subjects.has(heard.split(' ')[1]))
  if (!event || !isPrStateEvent(event) || !subjects.has(event.subject?.toLowerCase() ?? '')) {
    return carried.slice(-MAX_HEARD)
  }
  const told = heardOf(event)
  return [...carried.filter((heard) => heard !== told), told].slice(-MAX_HEARD)
}

/** The event is pull request state the wait had already heard when it was made. */
export function alreadyHeard(automation: Pick<Automation, 'once'>, event: PrStateEvent): boolean {
  return isPrStateEvent(event) && (automation.once?.heard?.includes(heardOf(event)) ?? false)
}
