# Let an agent see and use the screen

With computer use, an agent takes a screenshot of the primary display and, if
you allow it, clicks and types on that display, in any program. Use it for
desktop programs that have no API and no command line.

It is off by default. Nothing happens until all three of these are true:

1. The agent definition lists the `computer.use` tool.
2. Your application grants access for one session, after a person agreed.
3. The grant is still valid: not expired, not stopped, not used up.

The model cannot grant, extend or restore access. Only your application can.

## Requirements

| Requirement | Detail |
|---|---|
| Where the engine runs | On the same machine as the screen, started by your application (the default for the TypeScript SDK, and `managed` in Rust). A remote service does not see a user's screen |
| Operating system | Windows. On other systems the engine reports that the platform is not supported |
| Model | One that accepts images. The screenshot is sent to the model provider you configured |

Check before you show the feature in your interface:

```typescript
const capability = harness.capabilities.computer_use; // { tool: 'computer.use', platform: 'windows' | null }
const usable = typeof capability?.platform === 'string';
```

## Grant, read and end access

### TypeScript

```typescript
const agent = harness.createAgent({
  name: 'desk',
  instructions: 'Use the screen only for the task the user gave.',
  tools: ['computer.use'],
});
const session = await agent.newSession();

// After the person agreed. `input: false` lets the model look only.
await session.computerUse.enable({ input: false, minutes: 5 });

const status = await session.computerUse.status();
// { enabled: true, input: false, forSession: false, secondsLeft: 297 }
// { enabled: false, input: false, forSession: false, offReason: 'task_finished' }

// Keep access for later turns of this session too, for up to an hour.
await session.computerUse.enable({ input: true, minutes: 60, forSession: true });

await session.computerUse.disable();
```

### Rust

```rust
use openworker_sdk::agents::*;
use std::time::Duration;

let screen = session.computer_use();
screen.enable(ComputerAccess::view()).await?;                      // look only, 5 minutes
screen.enable(ComputerAccess::control().duration(Duration::from_secs(600))).await?;
// Keep access for later turns of this session too, for up to an hour.
screen.enable(ComputerAccess::control().for_session().duration(Duration::from_secs(3600))).await?;
let status = screen.status().await?;                // enabled, input, for_session, seconds_left, off_reason
screen.disable().await?;
```

`enable` takes a duration from one minute to one day, as a whole number of
seconds. Without one, access lasts five minutes. Calling `enable` again on the
same session replaces the grant, for example to add or remove input.

A grant is for one turn unless you ask for the session:

| Grant | Ends when |
|---|---|
| For one turn (default) | The first turn that uses the screen finishes |
| For the session (`forSession: true`, `.for_session()`) | The time runs out, or any event in "When access ends" except a finished turn |

## One question, not one per action

While a session holds a grant, the engine does not raise its usual approval
question for each `computer.use` call. The person answered once, in your
application, and that answer covers every screenshot, click and key press until
the grant ends. This holds in every approval mode. Without a grant, a call is
refused, and the model is told that only the person can switch access on.

With control, there is one more question for each program, described next.

## Each program is allowed by the person

A grant of control lets the agent click and type in the Start menu, the taskbar
and the desktop. The first time it tries to click or type in any other program,
the engine holds the action and your application asks the person.

1. The agent's call waits, for up to two minutes.
2. `status()` shows `appRequest` (Rust: `app_request`): the program's full path
   in `app` and its file name in `name`. `paused` is true.
3. Your application asks the person and calls `answerApp(app, allow)` (Rust:
   `answer_app`).
4. After a yes, nothing has been clicked or typed yet. The agent is told to
   take a new screenshot and repeat the action. After a no, the agent is told
   not to try that program again under this grant.

If nobody answers in two minutes, the call is refused and the question stays
open. A grant for one turn is kept past the end of that turn while the question
is open, so a late answer still counts.

```ts
const screen = session.computerUse;
const status = await screen.status();
if (status.appRequest) {
  const yes = await askThePerson(`Let the agent use ${status.appRequest.name}?`);
  await screen.answerApp(status.appRequest.app, yes);
}
```

```rust
let screen = session.computer_use();
if let Some(request) = screen.status().await?.app_request {
    let yes = ask_the_person(&request.name).await;
    screen.answer_app(&request.app, yes).await?;
}
```

An answer lasts as long as the grant. To let the person say "always", keep the
`app` value yourself and pass it with the next grant: `enable({ input: true,
apps: [...] })`, or `enable_with_apps(access, &apps)` in Rust. The engine keeps
no list between grants. The path can contain the person's user name, so do not
send it anywhere else. The model is given file names only.

Terminals, the Run box and code editors that contain a terminal are refused
outright and the person is never asked about them. Typing there would be the
same as running shell commands, which have their own tool and approvals. An
editor the engine does not know is asked about by name, like any other program.

## Pause while you ask the person anything

While an agent has control, it must not be able to answer a question that is
meant for the person. Before your application shows any question (a tool
approval, a confirmation, the consent question for another agent), call
`pause()`. Call `resume()` when the person has answered. Between the two, every
click and key press from every agent on this engine is refused; screenshots are
still allowed. The engine does not do this for you, because it cannot see your
application's questions.

```ts
await session.computerUse.pause();
try {
  answer = await askThePerson(question);
} finally {
  await session.computerUse.resume();
}
```

A pause belongs to the session that asked for it and ends if that session is
closed. A question about a program pauses input by itself.

## Ask the person first

Your application decides when to call `enable`, so the question to the person
is yours to ask. Because nothing asks again afterwards, the question has to say
plainly what the person is agreeing to. Ask two things: what kind of access,
and for how long. Recommended wording:

```text
The agent "desk" wants to use your computer.

  ( ) View only
      It takes pictures of your main screen and sends them to the
      model provider. Anything visible is included, such as email
      or chats. It cannot click or type.

  ( ) Control
      It takes pictures of your main screen and sends them to the
      model provider. It can also:
      - click and type in the Start menu, the taskbar and the desktop
      - click and type in each program you allow: you are asked
        once for every program, the first time it wants to use it
      - paste whatever you last copied
      It cannot use a terminal, the Run box or a code editor with a
      terminal. It cannot click or type while a question is waiting
      for your answer.
      What it does is done as you, and some of it cannot be undone.
      Text on the screen, such as a web page or an email, can
      mislead it. Inside a program you allowed, it will not ask
      before each click or keystroke.

Press Ctrl+Alt+Escape to stop it at any time.

[ Allow for this turn ]  [ Allow for this session ]  [ Deny ]
```

For "this session", also say how long the grant lasts. Do not call `enable`
from a tool, a hook or anything the model can trigger.

## When access ends

| Event | `offReason` |
|---|---|
| Your application called `disable`, cancelled the turn or closed the session | `stopped` |
| The time ran out | `expired` |
| A turn that used the screen finished (grant for one turn) | `task_finished` |
| A turn failed (grant for one turn) | `task_failed` |
| The person pressed Ctrl+Alt+Escape | `emergency_stop` |
| The screen was locked | `screen_locked` |
| The computer slept | `computer_slept` |
| The engine stopped or restarted | `not_enabled` |

Each ending is written to the session journal as a `tool_control_updated`
event with its reason, beside the record of what your application granted. An
ending your application did not ask for is written the next time the engine
handles a turn, a control request or a close for any session.

A turn that only answers in text does not use up a grant for one turn. A turn
that took a screenshot or sent input does: grant access again for the next
task, or grant it for the session.

Several sessions can have access at once, up to 32 in one engine; one more
gets a `busy` error. One of them uses the screen at a time. A session takes the
screen with a call and keeps it until its turn ends or 45 seconds pass without
a call. A call made meanwhile by another session waits in line, first come
first served, for up to two minutes, and is then refused with `screen_busy`;
that session's access is unchanged. `status()` says `using` for the session on
the screen and `waiting` for one in line. The line is kept per engine process.

While an agent is at work, the tool draws a mark on the desktop for the person:
a thin frame and a small label, blue while the agent controls the screen, amber
while it waits for the person, grey while it can only look. The mark is left
out of screenshots. Give the agent's name with the grant (`agent` in
TypeScript, `enable_as` in Rust; at most 40 characters on one line) and the
label names it.

## What the model does

The model works in a loop: take a screenshot, do one action, take a screenshot
again to see the result.

- Each click, text entry, scroll or key press needs the newest screenshot, taken
  less than 30 seconds earlier.
- A click may land on the taskbar, the Start menu, the desktop, or a program the
  person allowed. Typing and key presses go to the window in front, under the
  same rule. Anything else is held or refused (see the codes below).
- If a different window came to the front since the screenshot, the action is
  refused, because the model would be acting on an old picture.
- Input into the application that controls the agent is refused (error
  `controlling_app`). That is the engine's own process and the processes that
  started it, such as your application or the terminal it runs in, but not the
  Windows desktop itself. An agent therefore cannot answer a question your
  application asks the person.
- Before each action there is a three-second countdown.
- Text entry is limited to 256 characters of plain text, and key presses to
  navigation keys and a few editing shortcuts.

A refused action tells the model why, with one of these codes:

| Code | Meaning |
|---|---|
| `app_not_approved` | The person is being asked about this program and has not answered |
| `app_denied` | The person said no to this program |
| `app_unknown` | Windows would not say which program owns the window |
| `command_window` | A terminal, the Run box or a code editor with a terminal |
| `administrator_window` | A window of a program that runs as administrator. Windows drops input sent to it, and the person is not asked |
| `waiting_for_person` | Input is paused while a question waits for the person |
| `screen_busy` | Another agent is using the screen, and the call waited two minutes for it |
| `input_incomplete` | The window in front changed while text was typed; the rest was not typed |

## When the engine runs on a server

A server cannot see a user's screen. For an application that registers its
agent with a server (`service.registerAgent`), the tool runs in a small helper program
on the user's machine, started by your application there. The helper holds the
access and every rule on this page. The server only passes requests through.

```typescript
import { ComputerHelper, Harness } from '@openworkerai/harness-sdk';

const service = await Harness.connect({ url, namespace, credentials });

// On the user's machine. `path` is the helper program, or set OPENWORKER_COMPUTER_HELPER.
const helper = await ComputerHelper.start({ path });
const registered = await service.registerAgent({
  name: 'desk',
  model: 'your-model',
  instructions: 'Use the screen only for the task the user gave.',
  tools: { computer_use: helper.tool() },
});
helper.attach(registered);

const session = await registered.agent.newSession();
// The same calls as with a local engine, after the person agreed on this machine.
const screen = helper.session(session.id);
await screen.enable({ input: false, minutes: 5 });
await screen.status();
await screen.disable();

await helper.close(); // every access ends with the helper
```

What is different from a local engine:

| Point | With a server |
|---|---|
| Tool name | `computer_use`, because a registered tool's name has no dot |
| Where the person agrees | On their own machine, to your application there. The server can never grant access |
| Where the screenshot goes | From the user's machine through your server to the model provider. Say so when you ask |
| What the server knows | Whether access is on and for how long, as the helper reports it. It starts from "off", also after a restart or a reconnect |
| Before each screenshot is sent on | The server asks the helper once more and waits two seconds. No answer means the screenshot is dropped |
| The helper stops or the machine goes offline | Every access is gone. The person has to give it again |
| A refused action | The model gets `{ error: { code, message } }` as the tool's result, with the codes this page lists |

The server keeps a screenshot in memory only, as a local engine does, and sends
only the newest one.

## Errors

Both SDKs report these as their own error type (`ComputerUseError`):

| Reason | Meaning | What to do |
|---|---|---|
| `not_available` | This engine does not hold the tool. Nothing was sent | Hide the feature |
| `unsupported_platform` | The engine cannot act on this operating system. Nothing was sent | Hide the feature |
| `busy` | Another session holds the screen | End access there, then try again |
| `tool_not_listed` | The session's agent does not list `computer.use` | Add the tool to the agent definition |

## Privacy and safety

- A screenshot shows everything on the primary display, including other
  programs, notifications and anything private that is open. Tell the person to
  close what they do not want shared.
- Screenshots are kept in memory only. They are not written to the session
  journal, traces or recordings. Only the newest one is sent to the model, and
  none is sent after access ends.
- Text on the screen can contain instructions written by someone else, for
  example on a web page. Treat what the model does after reading the screen as
  untrusted. With input access, a misled model acts as the person inside every
  program the person allowed, outside any sandbox and outside the approval
  rules of the other tools. Grant input only for tasks that need it, for as
  short a time as the task needs, and allow only the programs the task needs.
- The rules above are guard rails on a desktop the agent shares with the
  person, not a wall. A program the person allowed can still start other
  things: a text editor can save a script, a file manager can open one. A
  separate screen for the agent, or approval from another device, is the
  stronger answer and is not built yet.
- Ctrl+V pastes whatever the person copied last, and the next screenshot shows
  it to the model provider. Tell the person to clear the clipboard if it holds
  something secret.
- The tool refuses to act while a modifier key or a mouse button is held, so it
  does not interfere with a person who is typing.
- Input is sent as the user who runs the engine. Windows does not let it reach
  programs running as administrator. Do not run the engine as administrator to
  work around this.
- Sent input cannot be undone. Ending access stops further actions only.

## Limits

- Primary display only.
- A program is known by the full path of its file. A Store app is known by its
  package name and publisher instead of its versioned folder, so an update does
  not ask again. The `app` value for a Store app is therefore not a folder that
  exists on disk.
- No drag, right-click, double-click or key combinations outside the listed ones.
- No video and no reading of text straight from programs: the model sees pixels.
- Lock screens and protected content cannot be captured.
