# Fathom recordings for closers who stay in one Zoom room

How Magnus decides which meeting a Fathom recording belongs to, and what it does when one recording holds several prospects. This describes the code as built in PR #286. The code is in `convex/fathom/`.

## Why

A closer who starts every call from a personal Zoom room gets recordings Fathom titles "Impromptu Zoom Meeting": only the closer is on the invitee list, yet Fathom marks the call `one_or_more_external`. Checked against one closer's 123 recordings from 31 days:

- 78 of 108 non-training recordings were "impromptu". The old rule (an outside invitee must be listed) treated them as internal and dropped them. Only 13 of 50 held meetings showed a recording.
- 8 recordings held 19 bookings between them: two or three prospects back to back in one file.
- Matching by time alone picked the neighbouring prospect's booking 4 times, and a wrong match blocks the right recording.
- Every booking's stored join link is a redirect page, so matching by meeting URL never fired.
- Fathom once put a whole 129-minute sales call under the closer's name.

## What is kept

- A recording is dropped as internal only when Fathom says `only_internal`, or when two or more proven team members spoke and nobody else did. "Proven" means the recorder, or a speaker whose email belongs to an active user; people are counted, not labels, so the recorder under two labels is one person. A display name alone never drops a call, a name with somebody else's email is somebody else, and a transcript with only the recorder is kept.
- Both drops keep the 7-day content-free trace Call insights reads.

## Which meeting

`evidence.ts` (pure) decides from who spoke and who was invited. Candidates are the recorder's meetings from 120 minutes before the recording to 30 minutes after it, of every status.

- **Evidence links.** An invitee or speaker email that is one of the person's confirmed emails. Or the name a guest spoke under: its tokens are a subset or superset of the person's name tokens (accents and case folded, device words like "iPhone" removed), pointing to exactly one candidate person. A full name stands alone; a first name also needs the speaker's first line within 30 minutes of the booking.
- **Never a link.** Time alone; a person with two candidate bookings; a meeting that already has a recording; a meeting a person took off this recording. These are stored as `suggestedMeetingIds` for a person to confirm with one click.
- Speaker names are compared inside the action and never stored, logged or scheduled.

Replayed over the 123 labeled recordings: 65 of 85 real bookings linked, none wrong, no real call dropped; the other 20 are suggestions or need a person. 42 of the 66 recordings that hold one booking count as one call straight away.

## One call or several

A recording that is **one call with one identified person** keeps its meeting on its own row, as before (`scope: "single"`). That needs all of: one link; every guest who says anything identified as that person (or, for a link from the calendar invite, at most one guest, with no email of their own); no silence of 10 minutes from the guests' side followed by more speech; no other booking of the closer scheduled while it ran. Even two words from an unnamed device stop a recording counting as one call: they are someone else's.

Any other recording with a link is a **source** (`scope: "shared"`, no `meetingId`). So is a recording with no link whose transcript shows two groups of guests one after another. Each meeting a source belongs to gets a **part**: a `callRecordings` row with `sourceRecordingId`, the meeting, and no transcript, summary, action items or link to the video. Everything that reads a recording by meeting (the meeting card, coverage, end of day, Call insights, Second opinion, the assistant) therefore finds the part, which holds one prospect's lines or nothing. A source's own transcript, summary and action items are never served.

A part gets its lines when its range of the source is verified. The lines are copied into the part's own file with the clock starting at zero, and its start and end become the part's own, so duration and attendance are measured on that call. `parts.ts` is the only code that creates, verifies or retires a part. Attaching a source to a meeting, from the list or through the assistant, adds a waiting part; only "It's all one call" in the split dialog makes the whole of a source one meeting's.

## Verifying a split

`tenants.fathomSplit.mode` (Settings → Fathom → Automatic checks, admins):

- `manual` (default): a person verifies every split.
- `shadow`: the three models run and their answer is kept on the job; a person still verifies. This is the trial.
- `auto`: an answer all three agree on is used; a person is asked only otherwise.

`segments.ts` (pure) proposes the places a call could end: a change of guests, a silence of 3 minutes from the guests' side, another booking's start time. Places with no guest speech between them are one place. `split.ts` sends the same text to `openai/gpt-6.2-sol` (high reasoning), `anthropic/claude-sonnet-5.5` and Jev through the Convex AI Gateway, zero data retention, with speakers shown as roles, never names. Each answers yes or no per place: do the outside people change here?

A split is used only when GPT and Claude give the same answers and report no change code didn't offer, Jev counts the same number of conversations and doesn't contradict any place it is sure about (probability 0.85 or more), and code then finds in every range one identified person and no other guest with real speech. A voter that names the line where a newcomer's conversation gets going, a little after the offered place, is read as yes to that place. A range runs from that person's first line to their last, so what the closer says alone between two calls belongs to neither, and a stray word from anyone else inside it is left out of the part. Speakers are identified for splitting by the same rules as for matching, over everyone booked around the recording. Anything else sets the source to `needs_review`.

Tried on the 8 real shared recordings (19 bookings) through the dev deployment, with the rules as they are now: 5 were accepted at once and a sixth on a second try, after one model returned an answer that couldn't be read. That gave 11 parts, every one for the right meeting, with not one word from anyone else and all of its own prospect's words. One recording needed a person because no speaker's name fitted a booked person, and one because Jev counted a different number of conversations. A check cost $0.11 to $0.21 and took about 10 seconds. The first run, with strict agreement, accepted 1 of 8; reading a late-named boundary as the offered place, and letting Jev veto only where it is sure, were added after it. These 8 recordings are therefore what the rules were tuned on, not an independent test: run `shadow` on new recordings before `auto`.

Leaving `auto` bumps the epoch at once: no automatic split from an earlier epoch is read again, and a cleanup takes those lines off their parts. Nothing limits what the checks cost: every check's cost is recorded on its job and the Fathom settings card shows the total for the last 30 days (the newest 500 checks at most, marked partial beyond that), and limits are to be set from those figures later. A two-hour recording costs about $0.30 to check. A source is checked at most ten times in one state, and each check tries at most three times. Each vote's largest possible cost is noted before any model is asked. A request that timed out (four minutes) or whose answer couldn't be read counts at that full amount, since it may have been billed.

The lines of a part are written to a file before the job hands them over. The job lists those files on its row, so a worker that dies leaves nothing behind: the next attempt, or the recovery pass, deletes them. (A worker that dies in the instant between storing a file and listing it would leave that one file; nothing references it, and it is not cleaned up.) An answer is used only if each meeting is still with the person the job read it for, and the source's transcript hasn't expired meanwhile.

A person works through the waiting recordings on the Recordings page (`desk.ts`; admins under Operations, closers from Today), which opens one at a time with who spoke. One press saves a split only when the models agree on every call, each call's person speaks in it, and nobody is left out: no guest with real speech outside the calls, and nobody else booked while it ran who has no recording. One press gives a whole recording to a meeting only when it has one caller by the same two tests. Anything else opens the split dialog. A decision about a whole recording keeps what it replaced (`decidedFrom`), so Undo puts it back exactly until something else changes the recording.

A person sets times in the split dialog (`review.ts`): who spoke and when, each call's meeting, start and end, a preview of the first and last lines, and "it's all one call" or "not a sales call". The suggested start and end for a call are when its person spoke, and none are suggested when someone else speaks in between; the preview lists everyone who speaks in a range. Times in the dialog are whole seconds, as Fathom's are: when two people speak in the same second at a call's edge, a range that takes one takes the other, the preview shows both, and the person chooses. A saved split replaces the recording's parts; a meeting taken off is remembered in `rejectedMeetingIds`, and automation never touches a recording a person decided on.

## Stored recordings

- `recovery.assessLegacy` looks once at every recording matched as one call before these rules. Nothing runs it: after the deploy a person runs it by hand, first with `dryRun: true` to read the counts, then with `dryRun: false`, and `recovery.unassessedCount` says when none are left. Whoever deploys runs it, in the same sitting. The action works through the recordings a page at a time in the background, so the counts to read are in the last `fathom.legacy.assessed` log line, not in what the command returns. `unassessedCount` reads the newest 1,000 recordings at most: its zero means all are assessed only when it also returns `complete: true`. Until then a recording matched under the old rules shows as it did before. One whose transcript shows a second caller (a guest who isn't the booked person, speaking outside the time that person was on), or that was matched by time or by meeting link alone to a meeting while the one who spoke gave another full name, becomes a source and what was read from its whole transcript comes off. The rest are marked `single` and keep everything. It has a dry run.
- "Sync past 90 days" imports the whole transcript lifetime (it was 30 days), so calls dropped by the old rule come back.
- "Find matches again" runs the matcher over a closer's stored unmatched recordings, fetching a transcript Fathom has by now. A recording Fathom says has no transcript is matched by who was invited, as a new one is; one whose closer is disconnected waits, because Fathom can't be asked. When Fathom asks to wait, the same page runs again after the wait, up to five times.

## Decisions

- **Parts are rows, not a link table.** A council of five planners voted for a meeting-link table with line ranges and Call insights keyed per link. Building it meant rewriting most of Call insights, which is live. Parts as rows give the same guarantee from the data's shape and leave the readers alone; the council's objections to this shape are met by deleting a retired part's lines and readings, by a Second opinion answer being dropped if its recording left the meeting, and by one expiry for a source and its parts.
- **A first name plus the clock links.** Most prospects join under a first name.
- **Existing readings stay** for recordings that pass the legacy check: they are as trustworthy as they were.
- Not built: re-checking a single call when a booking later lands inside it, and a link from a meeting's card to the exact second in the Fathom video.
