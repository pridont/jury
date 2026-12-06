# Changelog

## Unreleased

### In the terminal

- `jury`, the review in a terminal: cohorts and steps beside the hunk being read, with
  syntax colours, a line cursor, the mouse, notes, and the same marks as the extension.
- `jury notify` re-reads the change in every open `jury` when an agent finishes a turn,
  and `--open` opens one beside the agent.
- Notes go back to the agent's pane with `a`: through `JURY_SEND_COMMAND`, Rex, or a file.
- Reports its state to the terminal with the Program Status Protocol (OSC 7501).

## 0.1.0

First release on the VS Code Marketplace.

### Reviewing a change

- Review the working tree, staged changes, a branch, a single commit or a GitHub pull
  request, grouped into cohorts and layers in reading order.
- A walkthrough of the change before any code, whose reading order links to the code, and
  which says where the description promises something the diff does not do.
- Questions to check on each cohort, from a caller, a tester and someone running the code.
- Post notes back to a pull request as review comments, suggest changes, and reply to other
  reviewers.
- Counts of how much code outside the change uses each changed function.
- Lockfiles and generated files moved out of the way.
- Works without a model, grouped by file.

### Understanding code

- **Walk Me Through…**: ask how something works and get the code to read, in order.
- **Tour This Repository…**: the parts of a repository or folder in reading order, with a
  diagram. A saved tour is used as a map of the codebase when grouping later changes.

### Both

- Step through code with `alt+j` and `alt+k`, mark what you have read, and leave notes.
- Ask about the code you are reading with `@jury` in chat.
- Use the `claude` CLI or VS Code's built-in chat models.
