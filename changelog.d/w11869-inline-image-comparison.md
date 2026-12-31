- **Inline scrollable comparison viewer for preview images and stronger `publish_review` guidance** (w11869): consecutive
  inline images in chat messages, `ask_person` decision cards, and `Waiting on input` cards now render in an inline
  scrollable/flip-able comparison viewer with prev/next buttons, index/caption bar (`sides` / `look_at` / alt), horizontal
  scroll-snap, mouse-wheel and arrow-key flipping, and full-size Lightbox expand. `AskCard` now shares a single markdown
  root across multiple question stills so Lightbox paging works across all of them, and `Lightbox` also supports
  mouse-wheel paging when not zoomed in. `publish_attachment`'s tool description, return note for image files, and the
  orchestrator prompt now clearly steer preview/comparison images to `publish_review` (`/srv/fff/review/...`) instead of
  `att_` download chips.
