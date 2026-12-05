// A watch-pr wait re-made from the run its last wait woke: Orca Cloud tells the new wait the pull
// request's current state again under the same key, which must not wake it a second time. Only the
// run's own running turn continues the watch; events are shaped as the connector sends them.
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
      return {
        sessionId,
        cursor: { epoch: 'e', sequence: turns },
        submissions,
        items: (journal?.items ?? []).filter(
          (item) =>
            opened.has(item.itemId) ||
            (item.body.kind === 'turn' && opened.has(item.body.userItemId ?? ''))
        )
      }
    },
    queuedSendAnswer: async () => null,
    turnItem: async (sessionId, itemId) =>
      journals.get(sessionId)?.items.find((item) => item.itemId === itemId) ?? null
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
  })

  afterEach(async () => {
    await closeTestStores()
    vi.useRealTimers()
    rmSync(testState.dir, { recursive: true, force: true })
  })

  /** `automations watch-pr`, run from `caller` (a chat's agent, or none). */
  async function watchPr(pr: string, caller: string | undefined, botId = 'b1') {
    const wait: AutomationCreateInput = {
      name: `PR ${pr}`,
      prompt: 'Read the PR fresh.',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: 'r1::wt1',
      timezone: 'UTC',
      ...EVENT_ONLY_SCHEDULE,
      bot: { botId, runsIn: 'chat', chat: { sessionId: CHAT }, resultsTo: 'chat' },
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

  /** The wait's event starts its run; nothing yet says where the run went or that it dispatched. */
  function wake(wait: Automation, event: AutomationRunEvent): AutomationRun {
    const automation = store.listAutomations().find((entry) => entry.id === wait.id)
    if (!automation) {
      throw new Error('Wait not found.')
    }
    return store.createAutomationRun(automation, event.occurredAt, 'event', event)
  }

  /** `session`'s agent took the run's prompt into a running turn; unless `unrecorded`, the run then
   *  records that it was dispatched there, as it does once its launch returns. */
  function took(session: string, run: AutomationRun, unrecorded = false) {
    if (!unrecorded) {
      store.updateAutomationRun({ runId: run.id, status: 'dispatched', chatSessionId: session })
    }
    const messageId = automationRunOperationId(run, 'run-message')
    const journal = journals.get(session) ?? { submissions: [], items: [] }
    journals.set(session, journal)
    turns += 1
    journal.submissions.push({
      clientMessageId: messageId,
      fence: 1,
      payloadFingerprint: '',
      dispatchState: 'accepted',
      providerItemId: null,
      reason: null,
      submittedAt: NOW,
      resolvedAt: NOW
    })
    journal.items.push({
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

  /** `session`'s agent was busy on a user's message, and the run's prompt was steered into that
   *  running turn instead of opening its own. */
  function steered(session: string, run: AutomationRun) {
    took(session, run)
    const journal = journals.get(session)
    const submission = journal?.submissions.at(-1)
    const turn = journal?.items.at(-1)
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

  it("continues the run's own watch only: other chats, later requests and other bots hear it all", async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    const first = await watchPr(PR, undefined)
    const run = wake(first, passed)
    took(CHAT, run)

    const next = await watchPr(PR, CHAT)
    const teammate = await watchPr(PR, TEAMMATE)
    const otherBot = await watchPr(PR, CHAT, 'b2')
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

  it('counts a turn that took the prompt before the run recorded it, and never an untaken one', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    // Still pending, no dispatchedAt and no chat on the run: only the turn shows it was taken.
    took(CHAT, wake(await watchPr(PR, undefined), passed), true)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([false])

    // Marked dispatched (even failed after), but the chat's running turn took another message.
    turnsEnd(CHAT)
    const untaken = wake(await watchPr(PR, undefined), passed)
    store.updateAutomationRun({ runId: untaken.id, status: 'dispatched', chatSessionId: CHAT })
    store.updateAutomationRun({ runId: untaken.id, status: 'dispatch_failed' })
    const other = 'stablyai/orca#1'
    took(CHAT, wake(await watchPr(other, undefined), ciFinished(other, HEAD_A, 1, 'passed')))
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
  })

  it('pass, fail, pass again and a returning head each wake the continued watch once', async () => {
    const PR = 'stablyai/orca#54160'
    const pass1 = ciFinished(PR, HEAD_A, 1, 'passed')
    const fail2 = ciFinished(PR, HEAD_A, 2, 'failed')
    let wait = await watchPr(PR, undefined)
    const sequence = [
      pass1,
      fail2,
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

  it('a conflict resend starts nothing; a new conflict after a push does', async () => {
    const PR = 'stablyai/orca#54050'
    const conflicted = prConflicted(PR, 1)
    const first = await watchPr(PR, undefined)
    took(CHAT, wake(first, conflicted))
    const next = await watchPr(PR, CHAT)
    store.deleteAutomation(first.id)

    expect(wakes(next, [conflicted, prConflicted(PR, 2)])).toEqual([false, true])
  })

  it('a watch that stopped following hears a restarted key again', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    const first = await watchPr(PR, undefined)
    took(CHAT, wake(first, passed))
    const paused = await watchPr(PR, CHAT)
    store.deleteAutomation(first.id)
    // Paused, nothing follows the pull request, so the connector forgets it and starts over.
    store.updateAutomation(paused.id, { enabled: false })
    store.updateAutomation(paused.id, { enabled: true })
    expect(wakes(paused, [passed])).toEqual([true])

    // Every wait gone: a new watch from a fresh request hears the restarted key too.
    store.deleteAutomation(paused.id)
    turnsEnd(CHAT)
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
  })

  it('a new deadline keeps what the wait heard; another bot drops it', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    took(CHAT, wake(await watchPr(PR, undefined), passed))
    const next = await watchPr(PR, CHAT)
    store.updateAutomation(next.id, { once: { by: NOW + 3 * 60 * 60 * 1000 } })
    expect(wakes(next, [passed])).toEqual([false])

    store.updateAutomation(next.id, {
      bot: { botId: 'b2', runsIn: 'chat', chat: { sessionId: CHAT }, resultsTo: 'chat' }
    })
    expect(wakes(next, [passed])).toEqual([true])
  })

  it('counts a prompt steered into the turn already running', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    steered(CHAT, wake(await watchPr(PR, undefined), passed))
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([false])
  })

  it('still makes the wait when the chat cannot be read, and it hears everything', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    took(CHAT, wake(await watchPr(PR, undefined), passed))
    unreadable = true
    expect(wakes(await watchPr(PR, CHAT), [passed])).toEqual([true])
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('never shows a client what the wait heard', async () => {
    const PR = 'stablyai/orca#54160'
    const passed = ciFinished(PR, HEAD_A, 1, 'passed')
    took(CHAT, wake(await watchPr(PR, undefined), passed))
    const next = await watchPr(PR, CHAT)
    expect(next.once?.heard).toHaveLength(1)
    for (const capabilities of [undefined, []]) {
      const shown = automationForClient(next, { clientCapabilities: capabilities })
      expect(shown.once).toEqual({ by: next.once?.by })
    }
  })
})
