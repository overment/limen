---
touches:
  - limen.commands
opened: 2026-11-17
landed: 2026-11-17
---

# F972 · One list holds every open question for the owner

## Outcome

Adam, 2026-11-17 13:00 Warsaw, on the second Alice complaints report (`~/Downloads/alice-complaints-review.html`): "Lets implement this". Adam reads one list of every decision that waits on him, oldest first, each once, and his answer goes back to the session that asked. Today a question lives only in an agent's last message: on Alice about thirty piled up in one day, repeated across coordinators.

## Scope

- Tickets already carry `needs-adam:` and `needs-adam-on:` (`src/picture/tickets.ts`); only the picture shows them. Build on that field, add no second store for a question that has a ticket.
- `limen ask "question" [--ticket FNNN]`: with a ticket it sets the ticket's `needs-adam` fields; without one it appends one line to the plant's `spec/asks.md` (time, session, plant), the way `limen complain` appends.
- `limen asks`: every open question of every plant on this seat, oldest first, with a short id; a question that two sessions asked in the same words shows once.
- `limen answer <id> "text"`: records the answer beside the question (the ticket field goes, the line gets its answer), and sends one line to the asking session through the wake route when that session lives.
- The coordinator's guidance (`templates/` and the first prompt text that mentions owner decisions) says: record a question with `limen ask`, then name only the count in the reply.

## Out of scope

- A web page or a picture view of the list.
- Importing the questions that today's coordinators already wrote in their replies.

## Acceptance

- Tests in fixture plants: an ask with a ticket and one without both show in `limen asks`, oldest first; the same words twice show once; an answer removes it from the list and reaches a fake live session; with no live session the answer is still recorded.
- `limen asks` in a plant with tickets that hold `needs-adam` lists them without any `limen ask` call.

## Notes

`test/` is at 3,339 of its 3,500 lines and four jobs add tests today: this ticket adds at most 40 net lines there. It starts after F971 lands (both touch `src/commands/ticket.ts`).
