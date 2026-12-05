// A watch-pr wait re-made from the run its last wait woke: Orca Cloud tells the new wait the pull
// request's current state again under the same key, which must not wake it a second time. Only the
// chat's current turn, when it took that run, continues the watch, for that same chat, and only while
// the earlier wait still follows; events are shaped as the connector sends them.
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  EVENT_ONLY_SCHEDULE,
  type AutomationRunEvent
} from '../../shared/automation-event-triggers'
import type {
  Automation,
  AutomationCreateInput
} from '../../shared/automations/automation-definition'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
import type { AutomationBotTarget } from '../../shared/automation-bot-target'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { takingAutomation } from './automation-trigger-runs'
import { heardFromCallerTurn, type AutomationRunChatReads } from './automation-wait-continuation'
import { automationRunOperationId } from './launch/automation-run-operation'
import { automationForClient } from '../runtime/rpc/google-rules-for-client'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`encrypted:${plaintext}`, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8').slice('encrypted:'.length)
  }
}))

const NOW = Date.parse('2026-12-05T18:11:25Z')
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)
const CHAT = 'chat-ranger'
const TEAMMATE = 'chat-teammate'

/** The connector's ci_finished: once per result on a head, keyed by its generation. */
function ciFinished(pr: string, head: string, gen: number, result: 'passed' | 'failed') {
  const text =
    result === 'passed'
      ? `All 12 checks passed on ${head.slice(0, 7)}. Mergeable: yes.`
      : `CI finished on ${head.slice(0, 7)}: 1 of 12 did not pass: lint (failure). Mergeable: yes.`
  return prEvent(pr, 'ci_finished', `ci-finished:777:${head}:${gen}`, `${text} [result=${result}]`)
}

/** The connector's pr_conflicted: once per conflict, a new one after a push that still conflicts. */
function prConflicted(pr: string, gen: number) {
  const key = `pr-conflicted:777:${pr.split('#')[1]}:${gen}`
  return prEvent(pr, 'pr_conflicted', key, 'Conflicts with main.')
}

function prEvent(
  pr: string,
  event: 'ci_finished' | 'pr_conflicted' | 'review',
  key: string,
  text: string
): AutomationRunEvent {
  // After any wait here is made, so only what it heard can refuse it.
  return {
    triggerId: event,
    source: 'github',
    event,
    key,
    subject: pr,
    occurredAt: NOW + 60_000,
    text
  }
}

type ChatJournal = { submissions: AgentJournalSubmission[]; items: AgentJournalRenderItem[] }

describe('a re-made pull request wait', () => {
  let store: Awaited<ReturnType<typeof createStore>>
  /** Each chat's journal, as the run's prompt and the turns that took it leave it. */
  let journals: Map<string, ChatJournal>
  let turns: number
  let unreadable: boolean
  /** What happens in the chat while the run's prompt is being looked up. */
  let duringRead: (() => void) | undefined

  const chat: AutomationRunChatReads = {
    // As the journal reads a run: its own sends, and only the turns they opened.
    automationRun: async (sessionId, messageId, inputIds) => {
      if (unreadable) {
        throw new Error('The chat host stopped.')
      }
      const ids = new Set([messageId, ...inputIds])
      const journal = journals.get(sessionId)
      const submissions = (journal?.submissions ?? []).filter((send) =>
        ids.has(send.clientMessageId)
      )
      const opened = new Set(
        submissions.flatMap((send) => [
          agentJournalSubmissionKey(send.clientMessageId),
          ...(send.answeredInTurn?.via === 'start' ? [send.answeredInTurn.turnItemId] : [])
        ])
      )
      const snapshot = {
        sessionId,
        cursor: { epoch: 'e', sequence: turns },
        submissions: structuredClone(submissions),
        items: structuredClone(
          (journal?.items ?? []).filter(
            (item) =>
              opened.has(item.itemId) ||
              (item.body.kind === 'turn' && opened.has(item.body.userItemId ?? ''))
          )
        )
      }
      duringRead?.()
      return snapshot
    },
    queuedSendAnswer: async () => null,
    // The chat's newest turn, while it runs.
    isCurrentTurn: async (sessionId, turnItemId) => {
      const newest = journals.get(sessionId)?.items.at(-1)
      return (
        newest?.itemId === turnItemId &&
        newest.body.kind === 'turn' &&
        newest.body.state === 'running'
      )
    }
  }

  beforeEach(async () => {
    testState.dir = mkdtempSync(join(tmpdir(), 'orca-wait-heard-test-'))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    store = await createStore()
    store.addRepo({ id: 'r1', path: '/repo', displayName: 'test', badgeColor: '#fff', addedAt: 1 })
    journals = new Map()
    turns = 0
    unreadable = false
    duringRead = undefined
  })

  afterEach(async () => {
    await closeTestStores()
    vi.useRealTimers()
    rmSync(testState.dir, { recursive: true, force: true })
  })

  /** `automations watch-pr`, run from `caller` (a chat's agent, or none); it runs in CHAT unless
   *  `to` says otherwise. */
  async function watchPr(
    pr: string,
    caller: string | undefined,
    to: Partial<AutomationBotTarget> = {}
  ) {
    const wait: AutomationCreateInput = {
      name: `PR ${pr}`,
      prompt: 'Read the PR fresh.',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: 'r1::wt1',
      timezone: 'UTC',
      ...EVENT_ONLY_SCHEDULE,
      bot: { botId: 'b1', runsIn: 'chat', chat: { sessionId: CHAT }, resultsTo: 'chat', ...to },
      on: (['ci_finished', 'pr_conflicted', 'review'] as const).map((event) => ({
        id: event,
        source: 'github',
        event,
        subject: pr
      })),
      once: { by: NOW + 2 * 60 * 60 * 1000 }
    }
    const heard = await heardFromCallerTurn(
      {
        automations: store.listAutomations(),
        runs: (ids) => store.listAutomationRunsByAutomation(ids),
        chat
      },
      caller,
      wait
    )
    return store.createAutomation({
      ...wait,
      once: heard.length > 0 ? { ...wait.once, heard } : wait.once
    })
  }

  function stored(wait: Automation): Automation {
    const automation = store.listAutomations().find((entry) => entry.id === wait.id)
    if (!automation) {
      throw new Error('Wait not found.')
    }
    return automation
  }

  /** The wait's event starts its run; nothing yet says where the run went or that it dispatched. */
  function wake(wait: Automation, event: AutomationRunEvent): AutomationRun {
    return store.createAutomationRun(stored(wait), event.occurredAt, 'event', event)
  }

  /** The wait's deadline starts its run. */
  function deadline(wait: Automation): AutomationRun {
    return store.createAutomationRun(stored(wait), NOW + 2 * 60 * 60 * 1000, 'scheduled')
  }

  /** `session`'s agent took the run's prompt into a new running turn; unless `unrecorded`, the run
   *  then records that it was dispatched there, as it does once its launch returns. */
  function took(session: string, run: AutomationRun, unrecorded = false) {
    if (!unrecorded) {
      store.updateAutomationRun({ runId: run.id, status: 'dispatched', chatSessionId: session })
    }
    const messageId = automationRunOperationId(run, 'run-message')
    journalOf(session).submissions.push({
      clientMessageId: messageId,
      fence: 1,
      payloadFingerprint: '',
      dispatchState: 'accepted',
      providerItemId: null,
      reason: null,
      submittedAt: NOW,
      resolvedAt: NOW
    })
    turnOpened(session, messageId)
  }

  function journalOf(session: string): ChatJournal {
    const journal = journals.get(session) ?? { submissions: [], items: [] }
    journals.set(session, journal)
    return journal
  }

  /** A running turn, opened by `messageId`: a person's message unless a run's prompt. */
  function turnOpened(session: string, messageId = `user-message-${turns + 1}`) {
    turns += 1
    journalOf(session).items.push({
      itemId: `turn-${turns}`,
      revision: 1,
      sequence: turns,
      observedAt: NOW,
      body: {
        kind: 'turn',
        turnId: `turn-${turns}`,
        state: 'running',
        userItemId: agentJournalSubmissionKey(messageId)
      }
    })
  }

  /** `session`'s agent was busy on a person's message, and the run's prompt was steered into that
   *  running turn instead of opening its own. */
  function steered(session: string, run: AutomationRun) {
    took(session, run)
    const journal = journalOf(session)
    const submission = journal.submissions.at(-1)
    const turn = journal.items.at(-1)
    if (!submission || turn?.body.kind !== 'turn') {
      throw new Error('No turn took the prompt.')
    }
    turn.body.userItemId = agentJournalSubmissionKey('user-message')
    submission.answeredInTurn = { turnItemId: turn.itemId, via: 'steer' }
  }

  /** The chat's running turns end, as a turn does before the chat takes its next message. */
  function turnsEnd(session: string) {
    for (const item of journals.get(session)?.items ?? []) {
      if (item.body.kind === 'turn') {
        item.body.state = 'completed'
      }
    }
  }

  /** Each event wakes the wait or doesn't. */
  function wakes(wait: Automation, events: AutomationRunEvent[]): boolean[] {
    return events.map((event) => takingAutomation(store, wait.id, event)?.id === wait.id)
  }

  /** A wait that woke on `event` and the chat turn that took its run. */
  async function wokeOn(pr: string, event: AutomationRunEvent): Promise<Automation> {
    const wait = await watchPr(pr, undefined)
    took(CHAT, wake(wait, event))
    return wait
  }

  it("continues the run's own watch only: other chats, later requests and other bots hear it all", async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    await wokeOn(PR, passed)

    const next = await watchPr(PR, CHAT)
    const teammate = await watchPr(PR, TEAMMATE)
    const otherBot = await watchPr(PR, CHAT, { botId: 'b2' })
    expect(wakes(next, [passed])).toEqual([false])
    expect(wakes(teammate, [passed])).toEqual([true])
    expect(wakes(otherBot, [passed])).toEqual([true])

    // A fresh request in the same chat, once the run's turn ended.
    turnsEnd(CHAT)
    const later = await watchPr(PR, CHAT)
    expect(wakes(later, [passed])).toEqual([true])
    // Anything new still wakes the continued wait.
    expect(
      wakes(next, [
        ciFinished(PR, HEAD_A, 2, 'failed'),
        ciFinished(PR, HEAD_B, 3, 'passed'),
        prEvent(PR, 'review', 'review-1', 'Approved.')
      ])
    ).toEqual([true, true, true])
  })

  it('tells a wait for another chat, a new conversation or another person all of it', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    await wokeOn(PR, passed)
    // Made from the run's own turn, but to someone who never heard it.
    const elsewhere = [
      await watchPr(PR, CHAT, { chat: { sessionId: 'chat-c' } }),
      await watchPr(PR, CHAT, { runsIn: 'new', chat: undefined }),
      await watchPr(PR, CHAT, { home: 'teammate-account' }),
      await watchPr(PR, CHAT, { chat: undefined })
    ]
    expect(elsewhere.map((wait) => wakes(wait, [passed])[0])).toEqual([true, true, true, true])

    // A continued wait moved to another chat or person forgets what it heard.
    const moved = await watchPr(PR, CHAT)
    const home = await watchPr(PR, CHAT)
    store.updateAutomation(moved.id, {
      bot: { botId: 'b1', runsIn: 'chat', chat: { sessionId: 'chat-c' }, resultsTo: 'chat' }
    })
    store.updateAutomation(home.id, {
      bot: { botId: 'b1', runsIn: 'chat', chat: { sessionId: CHAT }, resultsTo: 'chat', home: 'x' }
    })
    expect([...wakes(moved, [passed]), ...wakes(home, [passed])]).toEqual([true, true])
  })

  it("counts only the chat's current turn, when it took the run", async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    // Still pending, no dispatchedAt and no chat on the run: only the turn shows it was taken.
    took(CHAT, wake(await watchPr(PR, undefined), passed), true)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([false])

    // A newer turn is running: the run's turn still reads running, but the request is the newer one's.
    turnOpened(CHAT)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])

    // The turn ended, or another took over, while the run was looked up.
    turnsEnd(CHAT)
    const ending = await wokeOn(PR, passed)
    duringRead = () => turnsEnd(CHAT)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
    store.deleteAutomation(ending.id)
    await wokeOn(PR, passed)
    duringRead = () => turnOpened(CHAT)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
  })

  it('never counts a prompt the chat did not accept', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    // Marked dispatched, then failed, but the chat's running turn took another message.
    const untaken = wake(await watchPr(PR, undefined), passed)
    store.updateAutomationRun({ runId: untaken.id, status: 'dispatched', chatSessionId: CHAT })
    store.updateAutomationRun({ runId: untaken.id, status: 'dispatch_failed' })
    turnOpened(CHAT)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])

    // The journal shows the prompt and a turn for it, but the send was never accepted.
    turnsEnd(CHAT)
    await wokeOn(PR, passed)
    const send = journalOf(CHAT).submissions.at(-1)
    if (!send) {
      throw new Error('No send.')
    }
    send.dispatchState = 'unknown'
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
  })

  it('counts a prompt steered into the turn already running', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    steered(CHAT, wake(await watchPr(PR, undefined), passed))
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([false])
  })

  it('pass, fail, pass again and a returning head each wake the continued watch once', async () => {
    const PR = 'stablyai/orca#54160'
    const pass1 = ciFinished(PR, HEAD_A, 1, 'passed')
    let wait = await watchPr(PR, undefined)
    const sequence = [
      pass1,
      ciFinished(PR, HEAD_A, 2, 'failed'),
      ciFinished(PR, HEAD_A, 3, 'passed'),
      ciFinished(PR, HEAD_B, 4, 'failed'),
      ciFinished(PR, HEAD_A, 5, 'passed')
    ]
    const told: boolean[] = []
    for (const event of sequence) {
      // The resend of each earlier state comes first; then the new one.
      told.push(...wakes(wait, [pass1, event]))
      turnsEnd(CHAT)
      took(CHAT, wake(wait, event))
      const ran = wait
      wait = await watchPr(PR, CHAT)
      // The wait that woke is deleted once its run ends.
      store.deleteAutomation(ran.id)
    }
    expect(told).toEqual([true, true, false, true, false, true, false, true, false, true])
    // The same key with another result is new state.
    expect(wakes(wait, [ciFinished(PR, HEAD_A, 5, 'failed')])).toEqual([true])
  })

  it('carries what it heard through a deadline or a review wake', async () => {
    const PR = 'stablyai/orca#54050'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    const conflicted = prConflicted(PR, 1)
    const first = await wokeOn(PR, passed)
    const second = await watchPr(PR, CHAT)
    store.deleteAutomation(first.id)
    turnsEnd(CHAT)
    took(CHAT, wake(second, conflicted))
    const third = await watchPr(PR, CHAT)
    store.deleteAutomation(second.id)

    // Its deadline comes, then a review: each run's next wait still knows CI passed and the conflict.
    turnsEnd(CHAT)
    took(CHAT, deadline(third))
    const afterDeadline = await watchPr(PR, CHAT)
    store.deleteAutomation(third.id)
    expect(wakes(afterDeadline, [passed, conflicted])).toEqual([false, false])
    turnsEnd(CHAT)
    took(CHAT, wake(afterDeadline, prEvent(PR, 'review', 'review-1', 'Changes requested.')))
    const afterReview = await watchPr(PR, CHAT)
    store.deleteAutomation(afterDeadline.id)
    expect(
      wakes(afterReview, [
        passed,
        conflicted,
        prConflicted(PR, 2),
        ciFinished(PR, HEAD_B, 2, 'passed')
      ])
    ).toEqual([false, false, true, true])
  })

  it('a conflict resend starts nothing; a new conflict after a push does', async () => {
    const PR = 'stablyai/orca#54050'
    const conflicted = prConflicted(PR, 1)
    const first = await wokeOn(PR, conflicted)
    const next = await watchPr(PR, CHAT)
    store.deleteAutomation(first.id)

    expect(wakes(next, [conflicted, prConflicted(PR, 2)])).toEqual([false, true])
  })

  it('a wait that stopped following carries nothing, as its keys may have restarted', async () => {
    const PR = 'stablyai/orca#54050'
    const conflicted = prConflicted(PR, 1)
    // Paused while its run's turn goes on: nothing follows, so the connector may start over.
    const paused = await wokeOn(PR, conflicted)
    store.updateAutomation(paused.id, { enabled: false })
    expect(wakes(await watchPr(PR, CHAT), [conflicted])).toEqual([true])
    // Resumed since: it still didn't follow the whole time.
    vi.setSystemTime(NOW + 1_000)
    store.updateAutomation(paused.id, { enabled: true })
    expect(wakes(await watchPr(PR, CHAT), [conflicted])).toEqual([true])

    // Moved off the pull request, and back.
    turnsEnd(CHAT)
    const moved = await wokeOn(PR, conflicted)
    const other = 'stablyai/orca#1'
    store.updateAutomation(moved.id, { on: stored(await watchPr(other, undefined)).on })
    expect(wakes(await watchPr(PR, CHAT), [conflicted])).toEqual([true])
    vi.setSystemTime(NOW + 2_000)
    store.updateAutomation(moved.id, { on: stored(paused).on })
    expect(wakes(await watchPr(PR, CHAT), [conflicted])).toEqual([true])
  })

  it('a resumed wait and a new watch after every wait is gone hear a restarted key', async () => {
    const PR = 'stablyai/orca#54050'
    const conflicted = prConflicted(PR, 1)
    const first = await wokeOn(PR, conflicted)
    const next = await watchPr(PR, CHAT)
    store.deleteAutomation(first.id)
    store.updateAutomation(next.id, { enabled: false })
    store.updateAutomation(next.id, { enabled: true })
    expect(wakes(next, [conflicted])).toEqual([true])

    // Every wait gone: the connector forgot the pull request, and its next conflict reuses the key.
    store.deleteAutomation(next.id)
    turnsEnd(CHAT)
    expect(wakes(await watchPr(PR, CHAT), [conflicted])).toEqual([true])
  })

  it('a new deadline keeps what the wait heard; another bot drops it', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    await wokeOn(PR, passed)
    const next = await watchPr(PR, CHAT)
    store.updateAutomation(next.id, { once: { by: NOW + 3 * 60 * 60 * 1000 } })
    expect(wakes(next, [passed])).toEqual([false])

    store.updateAutomation(next.id, {
      bot: { botId: 'b2', runsIn: 'chat', chat: { sessionId: CHAT }, resultsTo: 'chat' }
    })
    expect(wakes(next, [passed])).toEqual([true])
  })

  it('still makes the wait when the chat cannot be read, and it hears everything', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    await wokeOn(PR, passed)
    unreadable = true
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('never shows a client what the wait heard or since when it followed', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    await wokeOn(PR, passed)
    const next = await watchPr(PR, CHAT)
    vi.setSystemTime(NOW + 1_000)
    store.updateAutomation(next.id, { enabled: false })
    const resumed = store.updateAutomation(next.id, { enabled: true })
    expect(resumed.once?.since).toBe(NOW + 1_000)
    expect(next.once?.heard).toHaveLength(1)
    for (const wait of [next, resumed]) {
      for (const capabilities of [undefined, []]) {
        const shown = automationForClient(wait, { clientCapabilities: capabilities })
        expect(shown.once).toEqual({ by: next.once?.by })
      }
    }
  })
})
