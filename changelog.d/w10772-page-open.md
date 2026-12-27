- Opening a page while the portal is busy is faster: the first page data is compressed in one step instead of up to a
  dozen that each waited for the busy main thread, up to 2.5 s in all (w10772).
