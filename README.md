# pi-atuin-recap

Start a fresh Pi session with the last completed assistant reply and an Atuin thread reference instead of the full conversation.

```sh
pi install git:github.com/jpagh/pi-atuin-recap
```

Run `/reload`, then use `/recap` or `/recap <message>`. Looking up older details requires Atuin Threads to have indexed the previous session on that machine.

When the prompt cache is likely expired (30 minutes if no estimate is available), Pi offers **Reference context** or **Full context** before sending. Use ↑/↓ to choose, Ctrl+P to cycle models, Shift+Tab to cycle effort, Enter to send, or Esc to cancel.
