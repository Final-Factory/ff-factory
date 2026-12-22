- **The All projects chat looks and types like a project chat** (w8929, ben: "the input field for the main orchestrator
  looks terrible ... reuse the other input field, its nice and has the microphone", then "also take a look at th chat
  itself"). The box is the shared composer: rounded, with the mic and dictation, a reply strip, pasted or dropped images
  and its draft kept; a "To" pill inside it picks the project, and locks to the reply's project while you reply. The
  lines use the project chat's bubbles, Markdown, For you tag and jump-to-latest pill, each with its project's tag and a
  Reply button. Mermaid diagrams in every chat now use the portal's dark palette. Docs: master-view.md §10. Tests:
  e2e/master.spec.ts (sending, the To pill, dictating with the mic, no sideways scroll on a phone).
