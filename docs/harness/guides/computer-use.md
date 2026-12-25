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
      - click and type anywhere you can
      - open and use any program on this computer, including the
        Start menu, your browser, your files and a terminal
      - paste whatever you last copied
      What it does is done as you, and some of it cannot be undone.
      Text on the screen, such as a web page or an email, can
      mislead it. It will not ask you before each click or keystroke.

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

One session holds the screen at a time. A second session gets a `busy` error
until the first one ends its access.

## What the model does

The model works in a loop: take a screenshot, do one action, take a screenshot
again to see the result.

- Each click, text entry, scroll or key press needs the newest screenshot, taken
  less than 30 seconds earlier.
- A click may land anywhere on the display: another window, the taskbar, the
  Start menu, the desktop. Typing and key presses go to the window in front.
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
  untrusted. With input access, a misled model can open programs and run
  commands in a terminal as the person, outside any sandbox and outside the
  approval rules of the other tools. Grant input only for tasks that need it,
  for as short a time as the task needs.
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
- No drag, right-click, double-click or key combinations outside the listed ones.
- No video and no reading of text straight from programs: the model sees pixels.
- Lock screens and protected content cannot be captured.
