# Bookr WhatsApp listener

A small program for the billing PC. It is linked to the reception number as a WhatsApp linked device (like WhatsApp Web).
From the groups chosen in Bookr (Settings → WhatsApp groups) it picks up photos, PDF bills and plain text messages, and
sends them to Bookr. There they are read, paired and shown under **WhatsApp** for review.

**What it never does:**

- send anything to a private chat (except the optional morning Daily check to the owner's own number, section 3a);
- send anything in a group Bookr has not marked for posting, or anything Bookr did not queue;
- mark anything as read (the blue ticks);
- show the number as online or typing;
- change a group or a setting.

**What it does send** (the owner's choice, 29 Nov 2026): in the groups Bookr marks for posting, the text messages and ✅
reactions Bookr queued, at most 60 an hour per group (messages and reactions together). See section 3b.

`src/guard.js` stops the WhatsApp library itself from sending anything else, and `npm test` proves it with the real
library. Every hour the log has a `SENT … | BLOCKED …` line, and `npm run check-log` reads those lines and confirms it.

**What it skips without downloading:** private chats, groups not chosen in Bookr, voice notes, videos, stickers, the
reception number's own texts, and files over 10 MB.

**Before you start:** WhatsApp does not officially allow programs like this, and could restrict a number that uses one.
The listener keeps the risk low: it mostly reads, does little, and sends only the few posts Bookr queued, slowly. The
owner accepted this risk for the reception number. Try it on a test number first.

---

## 1. Try it first with a test number

You can do this on any computer, against Bookr on that computer or against the demo site.

**In Bookr:**

1. Set the secret the listener will use, at least 16 random characters.
   - Local: add `WA_INGEST_SECRET=...` to `.dev.vars`.
   - Demo: run `npx wrangler secret put WA_INGEST_SECRET`.
2. Run the migrations (`0039_whatsapp.sql`).

**In this folder:**

```
npm ci
copy .env.example .env      (Mac: cp .env.example .env)
```

Edit `.env`:

- `BOOKR_URL`: `http://127.0.0.1:8787` for local, or the demo site's address.
- `BOOKR_SECRET`: the same value as `WA_INGEST_SECRET`.

Then:

```
npm run link
```

A QR appears. On the **test** phone, go to WhatsApp → Settings → Linked devices → Link a device, and scan it. The program
says "Linked" and stops by itself after 20 seconds.

```
npm start
```

Within a minute, the test number's groups appear in Bookr under Settings → WhatsApp groups, under "Seen by the
listener, not read". Press **Read** on one test group and set its department.

Within the next minute, the listener starts reading that group (its log says "Reading 1 group"). Post a UPI screenshot
in the group, then a bill photo as a reply to it. Both appear under **WhatsApp** in Bookr within a minute, paired.

**Check these:**

| What | How |
|---|---|
| The photo appears within a minute, with the amount and UTR read | Post one in the test group |
| A bill sent right after is paired with it | Reply to the screenshot with the bill photo |
| The same image forwarded twice gives one item | Forward it again; the log says "not stored (same file)" |
| Messages sent while the listener was off appear after it starts | Stop it (Ctrl+C), post, start it again |
| Nothing from other groups or private chats | Post in one; nothing in Bookr, nothing in `data\` |
| A text in the group reaches Bookr | Type one in the test group; the log says "Sent text … to Bookr" |
| It sends nothing but what Bookr queued | `npm run check-log` says OK; on the phone, nothing was read, and only Bookr's posts appear in groups marked for posting |
| The warning in Bookr when it stops | Stop it; after 30 minutes the red banner shows on WhatsApp in Bookr |

When you are done, remove the test PC from the test phone (Linked devices), and delete `auth\`.

---

## 2. Set it up on the billing PC (Windows)

**You need:**

- Windows 10 or 11.
- Node.js 22 LTS (20 or newer works). Get it from nodejs.org, using the "Windows Installer (.msi)", with default options.
- The PC set never to sleep: Settings → System → Power → Screen and sleep → Sleep: **Never**. The listener can only
  read while the PC is on. Messages from a short time off are caught up when it starts again.

**Steps.** Open **PowerShell as administrator** (Start → type PowerShell → right-click → Run as administrator):

1. Put this folder at `C:\BookrListener`: copy the `listener` folder from the Bookr repo, or clone the repo and copy
   it from there.
2. `cd C:\BookrListener`
3. `npm ci`
4. `copy .env.example .env`, then `notepad .env`. Set `BOOKR_URL` to the live address and `BOOKR_SECRET` to the live
   `WA_INGEST_SECRET`. Save.
5. `npm run link`. On the **reception phone**: WhatsApp → Settings → Linked devices → Link a device, and scan the QR.
   Wait for "Linked".
6. `powershell -ExecutionPolicy Bypass -File windows\install-task.ps1`
7. `Start-ScheduledTask -TaskName 'Bookr WhatsApp listener'`

**What step 6 does:**

- It adds a Windows task, **Bookr WhatsApp listener**. The task starts the listener one minute after Windows starts,
  even when nobody signs in.
- Every 5 minutes it checks the listener is running, and starts it again if it stopped. Only one copy ever runs.
- It locks the folder so only Windows itself (SYSTEM) and administrators can open it. `auth\` holds the WhatsApp login.
  Anyone who copies it can read the reception number's messages.

**Check it:**

- Within a minute of step 7, Bookr's WhatsApp screen has no red banner.
- Settings → WhatsApp groups lists the reception number's groups.
- On the reception phone, Linked devices shows the PC as **Chrome (Windows)**.

**After a restart:** it starts again by itself. To check, open `C:\BookrListener\logs\` (the newest file) or Bookr.

---

## 2a. Link, switch or unlink the number from the POS (27 Nov 2026)

Once the listener runs on the PC (steps 1–4, 6 and 7 above), nobody needs to touch the PC to link a number. Step 5
(`npm run link`) can be skipped:

1. In the POS, the Owner opens **Settings › WhatsApp** and presses **Link a WhatsApp number** (or **Switch to another
   number**).
2. Within a minute the PC forgets any number it had and a QR appears on that page. It changes every 20 seconds.
3. On the phone to link: WhatsApp › Linked devices › Link a device, and scan it. The page then shows "Phone ending 1234".
   Nobody scanning in 3 minutes ends it; press Link again.
4. **Unlink** makes the PC forget its login and stop reading.

Only the Owner can do this, and only the QR picture goes to Bookr while linking, for 3 minutes at most. Only the last 4
digits of the number are kept. Switching or unlinking does not log the old phone out (that would mean sending something
to WhatsApp): remove the PC on the old phone too, under Linked devices.

## 3. Everyday

- **Choosing groups:** in Bookr, Settings → WhatsApp groups. Changes reach the listener within a minute. Nothing needs
  to be done on the PC. To limit this PC further, put group ids in `groups.txt` (one per line) and set
  `GROUPS_FILE=groups.txt` in `.env`. A group is read only when it is on both lists.
- **The log:** `logs\listener-YYYY-MM-DD.log`, in India time, kept for 30 days. It holds ids, group names and what was
  done, never message text.
- **Proof it sends only what is allowed:** run `npm run check-log` (in an administrator PowerShell, in the folder). It
  reads every hourly `SENT … | BLOCKED …` line:
  - SENT lists the protocol traffic any linked device sends (delivery receipts, acknowledgements, queries) and, when
    there were any, the allowed sends: `message:daily-check-to-owner`, `message:group-post`, `reaction:group-post` and
    `message:group-post-resend` (see 3b). The line then says "protocol and approved sends" instead of "protocol only".
  - BLOCKED should always be `none`.
- **Files Bookr refused** (not a photo or PDF, too large) are kept in `data\failed\` for a look. They are never sent
  again.

## 3a. The morning Daily check to the owner (optional)

Until a WhatsApp Business number is ready, the listener can send the Daily check to the owner's own WhatsApp each morning:
one PDF at phone width, with a short caption, at about `DAILY_AT` (it moves by up to `DAILY_JITTER` minutes each day).
It is the only thing the listener ever sends to a private chat:

- The POS gives a one-time link to the last closed shift's Daily check (read-only, that shift only, expires in a day),
  using `POS_REPORT_KEY`. The same key is in the POS's Worker secret `REPORT_KEYS`.
- The listener opens the link in a hidden Chrome (or Edge), saves the page as a PDF, and sends it to `DAILY_TO`.
- The guard lets it through only while a permit is open: 90 seconds, to that one number, 4 frames at most. Everything else
  stays as described above. The hourly log line shows it as `message:daily-check-to-owner`.
- It sends once per day at most, even after a restart, and not after 2 pm. A failed try is retried every 10 minutes, 5 times.

Set it up in `.env` (see `.env.example`). Turn it off by removing `DAILY_TO` and restarting.

## 3b. Posts in groups Bookr queued (29 Nov 2026)

Bookr can ask the listener to post in a group: a text message (for example asking for a missing bill, tagging the person
who sent the UPI photo, as a reply to it) or a ✅ reaction on a photo. The owner approved this on 29 Nov 2026, on these
terms:

- Only in the groups Bookr marks for posting (`postGroups` in each heartbeat answer; always among the groups it reads).
  Nothing to private chats.
- Only what Bookr queued: every 15 seconds while connected, the listener asks Bookr for what is waiting
  (`GET /api/wa/outbox`), sends each item and tells Bookr how it went (`POST /api/wa/outbox/ack`). An item is never sent
  twice, even after a restart.
- At most 60 an hour per group, messages and reactions together, counted over the last hour and kept on disk
  (`data\posts.json`), so a restart does not reset it. Items over the limit wait for later.
- Text messages and ✅ reactions only: no other emoji, no photos or files, no edits or deletes, no group changes.
- The guard lets one such frame through only while the listener's own send code has a permit open: for that one group,
  that one send (a message or a reaction), for 60 seconds. If a phone in the group could not decrypt the post and asks for
  it again, the library's resend of that same message to that group passes too (within 15 minutes). Everything else stays
  blocked, as before.
- To quote, react or tag, the listener keeps the ids of the messages it saw in read groups for 3 days
  (`data\keys.jsonl`, with the caption or the first 100 characters of a text for the reply bubble).

The log says `Posted a message for Bookr (…) in …` for each one (never the text), and the hourly line counts them. To stop
posting, unmark the groups in Bookr: nothing needs to be done on the PC.

## 4. When something is wrong

| Bookr or the log says | Do this |
|---|---|
| Red banner "Listener offline since …" | Is the PC on and online? In PowerShell (admin): `Get-ScheduledTask -TaskName 'Bookr WhatsApp listener'`, then look at the newest log |
| Log: "This PC is not linked" or "WhatsApp logged this PC out" | Relink (below). WhatsApp unlinks a device that has been off for about two weeks, or that was removed on the phone |
| Log: "Bookr refused the secret" | `BOOKR_SECRET` in `.env` must equal `WA_INGEST_SECRET` in Bookr |
| Log: "The send guard cannot be put in place" | The WhatsApp library changed. Keep the version in `package.json` and run `npm ci`. Update `src/guard.js` only with a developer |
| Log: "Gave up downloading" | WhatsApp no longer has that photo. Ask for it to be sent again |

**Relink** (in an administrator PowerShell, in the folder):

```
Stop-ScheduledTask -TaskName 'Bookr WhatsApp listener'
npm run link
Start-ScheduledTask -TaskName 'Bookr WhatsApp listener'
```

**Move to another number** (for example from the test number to reception): from the POS, Settings › WhatsApp ›
Switch to another number (section 2a). Or on the PC: stop the task, delete `auth\`, then relink with the other phone.

**Remove it:**

1. Run `powershell -ExecutionPolicy Bypass -File windows\uninstall-task.ps1`.
2. On the phone, remove the PC under Linked devices.
3. Delete the folder.

## 5. For developers

- `npm test` runs the tests (Node's own test runner, no build step).
  - `test/readonly.test.js` drives the real WhatsApp library and asks it to send a message, a reaction, read receipts,
    online status and typing. It checks the guard stops each one, and that a stand-in WhatsApp server receives nothing
    but frames the guard allowed; with a group post's permit open, that only one message or reaction to that one group
    passes. It also checks our code calls a sending function only in the two allowed places.
- The WhatsApp library (`baileys`) is pinned to an exact version. Before you update it:
  1. Run `npm test`.
  2. Read its `lib/Socket/socket.js`. Every frame must still go through `sendNode`, which shows it to the logger first.
  3. The listener checks this at start-up and refuses to run when it is not so.
- Calls to Bookr:
  - `POST /api/wa/ingest`: multipart, with `meta` and `file`.
  - `POST /api/wa/text`: JSON `{ messageId, groupId, senderNumber?, senderName?, sentAt, text, replyTo? }` for each plain
    text in a read group (queued on disk in `data/texts/`, like files).
  - `GET /api/wa/outbox` and `POST /api/wa/outbox/ack`: group posts Bookr queued (section 3b, `src/poster.js`).
  - `POST /api/wa/heartbeat`: every minute (every 5 seconds while a link from the POS is open). It says the linked
    number's last 4 digits and, while linking, the QR as rows of 0 and 1, then how the link ended. Bookr answers with
    `readGroups`, `postGroups` and `link` (the request to work on, if any; see `src/waLink.ts` in Bookr).
  - All send the secret in the `X-Bookr-WA-Secret` header. See `src/routes/wa.ts` in Bookr.
- Never commit `.env`, `auth/`, `data/` or `logs/`. The repo's `.gitignore` keeps them out.
