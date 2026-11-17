---
touches:
  - limen.sessions
  - limen.commands
opened: 2026-11-17
landed: 2026-11-17
---

# F969 · A steer counts as delivered only when the agent's session holds it

## Outcome

Adam, 2026-11-17 13:00 Warsaw, on the second Alice complaints report (`~/Downloads/alice-complaints-review.html`): "Lets implement this". A steer that Limen reports as delivered is in the agent's conversation. Until then the sender sees that it is not read yet, and a steer to an agent that is gone fails loudly. On Alice, 2026-11-16 and 11-17, six steers were marked delivered and accepted while their text never reached the agent; two of them carried Adam's orders (land now, do not install).

## Scope

- Cause 1: `deliver` in `hook/steering.ts` calls `pi.sendUserMessage(text, { deliverAs: "steer" })`, writes `accepted` and moves the steer to `delivered` as soon as the call returns. Pi's `sendUserMessage` returns at once and reports a refusal later through its own error event (`dist/core/agent-session.js`: `this.sendUserMessage(...).catch(...)`), so Limen never learns that a steer was refused or dropped.
- A steer moves to `delivered` only after the session shows it: use the event Pi gives for a message that entered the session (find the right one in Pi's extension docs: `input` with `source: "extension"`, a queue event, or the message in a later turn's context) and match the steer by its own text or a marker. Until then the claim stays and a later sweep sends it again, without ever putting the same steer in the conversation twice.
- Cause 2: `steer/ready` is written once and never removed, so `limen steer` accepts a steer for a job whose hook is gone (after a Herdr restart, a restored pane, an ended session). `ready` names the hook's process and goes at `session_shutdown`; `limen steer` checks that the process lives and otherwise fails with `not reached: no live session`.
- `limen steer` prints the truth: `delivered` when the session holds the steer within a short wait, else `queued: not read yet` with the reason it can know (agent in a tool call, no live session).
- The same rule holds for a steer at the start of a continued job and for a coordinator session.

## Out of scope

- Wakes (F942) and the group peer messages.
- Any change to Pi.

## Acceptance

- A hook test with a fake Pi whose `sendUserMessage` reports a later refusal: the steer is not in `delivered`, and a later sweep delivers it once.
- A steer to a job whose `ready` names a dead process fails with the plain line and leaves nothing in `inbox`.
- A trial against a real Pi session in a fixture plant (not a real plant): a steer at session start, one during a tool call and one at idle each end in the conversation exactly once. Record the session lines that show it.
- `limen steer` prints `queued: not read yet` when the fake session does not take the steer in time.

## Notes

`test/` is at 3,339 of its 3,500 lines and four jobs add tests today: this ticket adds at most 40 net lines there.
