- **Small jobs start on the Small tasks model list, whoever starts them (w11877).** "Small" was only the reason of one
  `start_agent` call, so a timed leg started without it, by FF Factory's timing order or by automatic dispatch, ran on the
  person's Workers list. A request now carries the mark (`smallMark`): `timed_place` sets it on the legs it files,
  `request_work`, `update_work` and `decide_work` take `small`, and every start, replacement and move reads it. A model a
  person names still wins. Start lines say which list picked the model. Queued timed legs are marked at the portal's start.
