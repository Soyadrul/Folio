/* Folio reader shell. Talks to Flutter through window.flutter_inappwebview. */
(function () {
  'use strict';

  const state = {
    settings: {
      mode: 'book',
      fontSize: 18,
      lineHeight: 1.5,
      fontFamily: 'Georgia, "Noto Serif", serif',
      textAlign: 'justify',
      hyphenation: true,
      margin: 16,
      foreground: '#1a1a2e',
      pageAnimation: true,
      tapZones: true,
      tapZoneWidth: 30,
      swipe: true,
      tapToStartStop: true,
      scrollSpeed: 40,
      autoStart: false,
    },
    index: -1,
    loadedStart: -1,
    loadedEnd: -1,
    hasPrev: false,
    hasNext: false,
    page: 1,
    pages: 1,
    section: null,
    auto: {
      running: false,
      speed: 40,
      last: 0,
      pos: 0,
      written: 0,
      raf: 0,
      started: false,
      stuckSince: null,
    },
    touch: null,
    lastReport: 0,
    progressTimer: 0,
    lastNeed: null,
    chapterToken: 0,
    pending: null,
    missing: [],
    history: [],
    // The last position reported to Dart, and the copy of it taken when a
    // resize burst starts. See `onResize`.
    position: null,
    resizeAnchor: null,
  };

  const viewport = () => document.getElementById('folio-viewport');
  const scroller = () => document.getElementById('folio-scroll');
  const content = () => document.getElementById('folio-content');
  const head = () => document.getElementById('folio-head');

  function post(type, data) {
    const payload = Object.assign({ type: type }, data || {});
    try {
      if (window.flutter_inappwebview && window.flutter_inappwebview.callHandler) {
        window.flutter_inappwebview.callHandler('folio', payload);
      }
    } catch (e) {
      /* Flutter side not ready. */
    }
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function isBook() {
    return state.settings.mode === 'book';
  }

  // Book pages are stored zero-based internally; the chrome shows 1-based.
  function displayPage() {
    return isBook() ? state.page + 1 : state.page;
  }

  function viewportSize() {
    const el = scroller();
    return {
      width: el ? el.clientWidth : window.innerWidth,
      height: el ? el.clientHeight : window.innerHeight,
    };
  }

  function applyCssVariables() {
    const size = viewportSize();
    const root = document.documentElement;
    const s = state.settings;
    root.style.setProperty('--folio-font-size', s.fontSize + 'px');
    root.style.setProperty('--folio-line-height', String(s.lineHeight));
    root.style.setProperty('--folio-fg', s.foreground);
    root.style.setProperty('--folio-align', s.textAlign);
    root.style.setProperty('--folio-font-family', s.fontFamily);
    // The side margin lives inside the page so taps in that strip still reach
    // the reader instead of a dead Flutter padding around the WebView.
    root.style.setProperty('--folio-margin', (Number(s.margin) || 0) + 'px');
    // Hyphenation only helps justified text, and the Settings switch is
    // disabled for other alignments. Keep the CSS in step with the UI so the
    // WebView cannot hyphenate when the user turned it off.
    root.style.setProperty(
      '--folio-hyphens',
      s.hyphenation && s.textAlign === 'justify' ? 'auto' : 'manual'
    );
    root.style.setProperty('--folio-page-width', size.width + 'px');
    root.style.setProperty('--folio-page-height', size.height + 'px');
    root.style.setProperty('--folio-image-max-height', (size.height * 0.96) + 'px');
    document.body.classList.toggle('folio-book', isBook());
    document.body.classList.toggle('folio-scroll', !isBook());
    document.body.style.background = 'transparent';
    // Give the book's own CSS a predictable box sizing model.
    content().style.boxSizing = 'border-box';
  }

  function setModeClass() {
    document.body.classList.toggle('folio-book', isBook());
    document.body.classList.toggle('folio-scroll', !isBook());
  }

  const HEADING_TAGS = {
    h1: true,
    h2: true,
    h3: true,
    h4: true,
    h5: true,
    h6: true,
  };
  const NON_TEXT_TAGS = { script: true, style: true };

  const MAX_MEASURED_ELEMENTS = 300;
  const MAX_MEASURED_TEXT = 20000;

  // `layoutVersion` changes only when element positions can have moved: a
  // resize, a settings change or a chapter splice. Scrolling changes the
  // viewport, not the document coordinates stored in the id index, so the index
  // survives the ~8 reports per second that auto-scroll produces.
  let layoutVersion = 0;
  const idIndex = new WeakMap();
  const scaleCache = new WeakMap();

  function invalidateLayout() {
    layoutVersion += 1;
  }

  // Length of the text that belongs directly to an element, excluding text
  // inside its children. Whitespace is ignored so indentation cannot outweigh
  // real prose when the chapter's dominant size is measured.
  function textLength(element) {
    return (element.textContent || '').replace(/\s+/g, '').length;
  }

  function directTextLength(element) {
    let children = 0;
    for (const child of element.children) children += textLength(child);
    return Math.max(0, textLength(element) - children);
  }

  // The size the chapter's body text has *relative to its section* under the
  // publisher's own CSS. Some books reduce the body to 0.75em and scale inline
  // spans back up with 1.33333em; forcing only the paragraph to the user size
  // leaves those spans 33% larger. Measuring the dominant text run lets the
  // reader scale the whole chapter uniformly instead, which keeps the book's
  // internal hierarchy (headings, small caps, footnotes) intact.
  function chapterTextMultiplier(section) {
    if (!section || !window.getComputedStyle) return 1;
    const size = viewportSize();
    const cacheKey =
      state.settings.fontSize + ':' + size.width + 'x' + size.height;
    const cached = scaleCache.get(section);
    if (cached && cached.key === cacheKey) return cached.multiplier;

    const base = parseFloat(window.getComputedStyle(section).fontSize) || 0;
    if (!base) return 1;

    const weights = new Map();
    const elements = [section].concat(
      Array.prototype.slice.call(section.querySelectorAll('*'))
    );
    // A 20 000-character chapter with thousands of inline spans does not need
    // every span measured: the dominant size is already clear after a few
    // hundred paragraphs. The sample also caps total text, so a chapter made
    // of huge table cells stops early instead of reading every cell twice.
    let inspected = 0;
    let textSeen = 0;
    for (const element of elements) {
      if (inspected >= MAX_MEASURED_ELEMENTS) break;
      const tag = String(element.localName || element.tagName || '').toLowerCase();
      if (NON_TEXT_TAGS[tag] || HEADING_TAGS[tag]) continue;
      const length = directTextLength(element);
      if (length === 0) continue;
      inspected += 1;
      textSeen += length;

      const computed = window.getComputedStyle(element);
      if (computed.display === 'none' || computed.visibility === 'hidden') {
        continue;
      }
      const elementSize = parseFloat(computed.fontSize) || 0;
      if (!elementSize) continue;
      weights.set(elementSize, (weights.get(elementSize) || 0) + length);
      if (textSeen >= MAX_MEASURED_TEXT) break;
    }

    let best = 0;
    let bestWeight = 0;
    for (const [elementSize, weight] of weights) {
      if (weight > bestWeight || (weight === bestWeight && elementSize > best)) {
        best = elementSize;
        bestWeight = weight;
      }
    }
    const multiplier = best > 0 ? best / base : 1;
    scaleCache.set(section, { key: cacheKey, multiplier: multiplier });
    return multiplier;
  }

  function normalizeSectionScale(section) {
    if (!section) return;
    const multiplier = chapterTextMultiplier(section);
    if (!isFinite(multiplier) || multiplier <= 0) return;
    const size =
      Math.round((state.settings.fontSize / multiplier) * 100) / 100;
    section.style.setProperty('--folio-chapter-font-size', size + 'px');
  }

  // Dart embeds the selected font as base64 @font-face rules. Keeping them in
  // one style element lets a font change take effect without reloading the
  // shell (which would lose the reading position).
  function setFontFaces(css, append) {
    let style = document.getElementById('folio-font-faces');
    if (!style) {
      style = document.createElement('style');
      style.id = 'folio-font-faces';
      const parent = document.head || document.documentElement;
      parent.insertBefore(style, parent.firstElementChild || null);
    }
    style.textContent = append ? style.textContent + css : css;
    // The font metrics can change once the bytes finish loading.
    invalidateLayout();
    relayout(80);
  }

  function sections() {
    return Array.prototype.slice.call(
      content().querySelectorAll('.folio-chapter')
    );
  }

  function sectionFor(index) {
    return sections().find(function (el) {
      return Number(el.getAttribute('data-folio-index')) === index;
    }) || null;
  }

  // Keep the loaded range and the edge flags describing what is actually in
  // the DOM. Trimming removes sections, and appending/prepending only updates
  // one end of the range, so deriving them from the page is the only reliable
  // way to know which neighbour to request next.
  function syncLoadedRange() {
    const list = sections();
    if (list.length === 0) {
      state.loadedStart = -1;
      state.loadedEnd = -1;
      state.hasPrev = false;
      state.hasNext = false;
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    state.loadedStart = Number(first.getAttribute('data-folio-index'));
    state.loadedEnd = Number(last.getAttribute('data-folio-index'));
    state.hasPrev = first.getAttribute('data-folio-has-prev') === '1';
    state.hasNext = last.getAttribute('data-folio-has-next') === '1';
  }

  function currentSection() {
    const list = sections();
    if (list.length === 0) return null;
    if (isBook()) {
      return state.section && document.body.contains(state.section)
        ? state.section
        : list[0];
    }
    // Chapters are appended in scroll mode, so the visible section must be
    // derived from the scroll position rather than the last loaded one.
    const probe = scroller().scrollTop + viewportSize().height * 0.33;
    let current = list[0];
    for (const el of list) {
      if (el.offsetTop <= probe) current = el;
      else break;
    }
    return current;
  }

  function chapterProgress() {
    const el = currentSection();
    if (!el) return 0;
    if (isBook()) {
      // A chapter that fits on one page is fully visible, so it is fully read.
      // Returning 0 here stopped overall progress short of 100 % in books
      // whose final chapter is a single page.
      return state.pages > 1 ? state.page / (state.pages - 1) : 1;
    }
    // The chapter can only scroll through `height - viewport` pixels. Using
    // the full height here made the value stop short of 1.0 and made a restore
    // land up to one screen away from the saved position.
    const range = Math.max(0, el.offsetHeight - viewportSize().height);
    if (range <= 0) return 1;
    return clamp((scroller().scrollTop - el.offsetTop) / range, 0, 1);
  }

  function sectionIdIndex(section) {
    const cached = idIndex.get(section);
    if (cached && cached.version === layoutVersion) return cached.items;
    const scroll = scroller();
    const book = isBook();
    const origin = book ? scroll.scrollLeft : scroll.scrollTop;
    const items = [];
    for (const element of section.querySelectorAll('[id]')) {
      const id = element.id;
      if (!id || id.indexOf('folio-') === 0) continue;
      const rect = element.getBoundingClientRect();
      items.push({
        element: element,
        id: id,
        start: (book ? rect.left : rect.top) + origin,
      });
    }
    idIndex.set(section, { version: layoutVersion, items: items });
    return items;
  }

  function visibleElementId() {
    const scroll = scroller();
    if (!scroll) return null;
    // Only the chapter on screen can own the resume anchor. Searching every
    // loaded chapter was the original O(number of ids) cost.
    const section = currentSection() || content();
    if (!section) return null;

    const items = sectionIdIndex(section);
    if (!items.length) return null;

    const book = isBook();
    const size = viewportSize();
    const box = scroll.getBoundingClientRect();
    const origin = book ? scroll.scrollLeft : scroll.scrollTop;
    const start = origin + (book ? box.left : box.top);
    const end = start + (book ? size.width : size.height);

    // Find the last element that starts at or above the viewport, then walk
    // forward. Ids are stored in document order, so binary search replaces the
    // old linear scan over every id before the viewport.
    let low = 0;
    let high = items.length - 1;
    let first = 0;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (items[middle].start <= start) {
        first = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    for (let index = first; index < items.length; index += 1) {
      const item = items[index];
      if (item.start >= end) break;
      const rect = item.element.getBoundingClientRect();
      const intersects = book
        ? rect.right > box.left + 2 && rect.left < box.right - 2
        : rect.bottom > box.top + 2 && rect.top < box.bottom;
      if (intersects) return item.id;
    }
    return null;
  }

  function postProgress() {
    // `computeLayout()` runs as soon as the shell initialises, before Dart has
    // sent the first chapter. Reporting `chapterIndex: -1` made the host save
    // "-1" as the resume position, which reopened the book at chapter 0.
    if (state.index < 0) return;
    state.lastReport = Date.now();
    state.progressTimer = 0;
    // While a resize is waiting to be restored the layout shows the old
    // scroll offset against the new page size. Reporting it would make Dart
    // save a position several pages away from the text the reader was on.
    if (state.resizeAnchor) return;
    const position = {
      chapterIndex: state.index,
      progress: chapterProgress(),
      element: visibleElementId(),
    };
    state.position = position;
    post('progress', {
      chapterIndex: position.chapterIndex,
      progress: position.progress,
      page: displayPage(),
      pages: state.pages,
      element: position.element,
    });
  }

  function reportProgress(force) {
    if (force) {
      clearTimeout(state.progressTimer);
      state.progressTimer = 0;
      postProgress();
      return;
    }
    const elapsed = Date.now() - state.lastReport;
    if (elapsed >= 120) {
      clearTimeout(state.progressTimer);
      state.progressTimer = 0;
      postProgress();
      return;
    }
    // Throttling must not drop the last event: without a trailing call the
    // final scroll position before the user stops could be skipped, and the
    // saved position would be a little behind the text on screen.
    clearTimeout(state.progressTimer);
    state.progressTimer = setTimeout(postProgress, 120 - elapsed);
  }

  function pushHistory() {
    if (state.index < 0) return;
    state.history.push({
      chapterIndex: state.index,
      progress: chapterProgress(),
      element: visibleElementId(),
      scrollTop: scroller().scrollTop,
      scrollLeft: scroller().scrollLeft,
    });
    if (state.history.length > 50) state.history.shift();
    post('history', { canGoBack: true });
  }

  function restoreHistoryEntry(entry) {
    if (entry.chapterIndex !== state.index) {
      // The target chapter must be loaded by Dart. Keep the rest of the stack
      // so the reader can go back further afterwards.
      post('restore', {
        chapterIndex: entry.chapterIndex,
        progress: entry.progress,
        element: entry.element,
      });
      return;
    }
    if (entry.element) {
      const section = sectionFor(entry.chapterIndex);
      const target = section
        ? Array.prototype.slice
            .call(section.querySelectorAll('[id]'))
            .find(function (el) {
              return el.id === entry.element;
            })
        : null;
      if (target) {
        target.scrollIntoView({ block: 'start', behavior: 'auto' });
        if (isBook()) {
          computeLayout();
          alignBookPage();
        }
        reportProgress(true);
        return;
      }
    }
    if (isBook()) {
      cancelPageTurn();
      scroller().scrollLeft = entry.scrollLeft;
      computeLayout();
      reportProgress(true);
    } else {
      // Chapters above may have been prepended or trimmed since the entry was
      // recorded, which moves every offset. Restore inside the chapter; the
      // absolute offset is only a fallback if the chapter is not on the page.
      if (!scrollToChapterPosition(entry.chapterIndex, entry.progress, null)) {
        scroller().scrollTop = entry.scrollTop;
      }
      reportProgress(true);
    }
  }

  function goBack() {
    const entry = state.history.pop();
    if (!entry) {
      post('history', { canGoBack: false });
      return;
    }
    post('history', { canGoBack: state.history.length > 0 });
    restoreHistoryEntry(entry);
  }

  // Scroll events fire continuously while a chapter loads. Without this
  // debounce every frame posted another `needChapter` for the same direction.
  function requestChapter(direction, index) {
    const now = Date.now();
    const last = state.lastNeed;
    if (
      last &&
      last.direction === direction &&
      last.index === index &&
      now - last.time < 250
    ) {
      return;
    }
    state.lastNeed = { direction: direction, index: index, time: now };
    post('needChapter', { direction: direction, chapterIndex: index });
  }

  function trimSections() {
    if (isBook()) return;
    const list = sections();
    if (list.length <= 3) return;
    const keepFrom = state.index - 1;
    const keepTo = state.index + 1;
    for (const el of list) {
      const index = Number(el.getAttribute('data-folio-index'));
      if (index >= keepFrom && index <= keepTo) continue;
      const top = el.offsetTop;
      const height = el.offsetHeight;
      el.remove();
      removeHeadFor(index);
      // Removing content above the reader shifts everything up; compensate so
      // the visible text does not jump. Content below needs no adjustment.
      if (top + height <= scroller().scrollTop) {
        scroller().scrollTop -= height;
        if (state.auto.running) {
          state.auto.pos -= height;
          state.auto.written = scroller().scrollTop;
        }
      }
    }
    syncLoadedRange();
    invalidateLayout();
  }

  // In Book mode the last column ends one margin short of the page boundary:
  // `#folio-content` is shifted right by the margin and its columns are
  // separated by two margins, so after N pages the text stops at N * width -
  // margin. The browser clamps `scrollLeft` to that scrollable width, which
  // left the last page of every chapter shifted right by one margin (double
  // margin on the left, none on the right). A 1 px marker at the end of the
  // last page makes every page boundary reachable.
  function updatePageEnd() {
    const scroll = scroller();
    if (!scroll) return;
    let marker = document.getElementById('folio-page-end');
    if (!marker) {
      marker = document.createElement('div');
      marker.id = 'folio-page-end';
      marker.setAttribute('aria-hidden', 'true');
      scroll.appendChild(marker);
    }
    if (isBook()) {
      const width = Math.max(1, viewportSize().width);
      marker.style.display = 'block';
      marker.style.left = state.pages * width - 1 + 'px';
    } else {
      marker.style.display = 'none';
    }
  }

  function computeLayout() {
    if (!content()) return;
    if (!isBook()) trimSections();
    const size = viewportSize();
    applyCssVariables();
    if (isBook()) {
      const width = content().scrollWidth;
      state.pages = Math.max(1, Math.ceil(width / Math.max(1, size.width)));
      updatePageEnd();
      const turn = pageTurnInFlight();
      const left = turn ? turn.target : scroller().scrollLeft;
      state.page = clamp(Math.round(left / Math.max(1, size.width)), 0, state.pages - 1);
    } else {
      updatePageEnd();
      const el = currentSection();
      if (el) {
        state.section = el;
        state.index = Number(el.getAttribute('data-folio-index'));
      }
      const height = el ? el.offsetHeight : scroller().scrollHeight;
      state.pages = Math.max(1, Math.ceil(height / Math.max(1, size.height)));
      const relative = el ? scroller().scrollTop - el.offsetTop : scroller().scrollTop;
      state.page = clamp(Math.floor(relative / Math.max(1, size.height)) + 1, 1, state.pages);
    }
    post('pages', {
      chapterIndex: state.index,
      page: displayPage(),
      pages: state.pages,
    });
    reportProgress(true);

    // A short chapter may never scroll, so the scroll handler cannot request
    // the next one. Ask as soon as the remaining content is under two screens.
    if (!isBook() && state.hasNext && !sectionFor(state.index + 1)) {
      const remaining =
        scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop;
      if (remaining < size.height * 2) {
        requestChapter(1, state.index);
      }
    }
  }

  let layoutTimer = 0;
  function relayout(delay) {
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(function () {
      computeLayout();
    }, delay == null ? 0 : delay);
  }

  // A chapter turn slides with a Web Animation, which must last as long as
  // the WebView's own smooth scroll between pages. Chromium times that scroll
  // by distance (sqrt(device pixels) / 60 seconds), so a full page takes far
  // longer than a fixed duration on a high-density screen. The estimate is
  // replaced by the measured duration once a page turn has finished.
  const pageTurn = {
    measuring: null,
    duration: 0,
    width: 0,
  };

  function pageTurnDuration() {
    const width = viewportSize().width;
    if (pageTurn.duration > 0 && pageTurn.width === width) {
      return pageTurn.duration;
    }
    const ratio = Number(window.devicePixelRatio) || 1;
    return clamp((Math.sqrt(width * ratio) / 60) * 1000, 150, 1000);
  }

  // The page counter shows the target of an animated turn as soon as it
  // starts. Scroll events during the animation still report the offset of
  // the page being left, and deriving the page from them made the counter
  // flicker back to the old page until the scroll passed half way. While a
  // turn is in flight, its target is the current page.
  function pageTurnInFlight() {
    const turn = pageTurn.measuring;
    if (!turn) return null;
    // A scroll that never lands (the chapter shrank, the WebView resized)
    // must not pin the page forever.
    if (performance.now() - turn.start > 1500) {
      pageTurn.measuring = null;
      return null;
    }
    return turn;
  }

  function cancelPageTurn() {
    pageTurn.measuring = null;
  }

  function startPageTurnMeasure(left, page) {
    const now = performance.now();
    const running = pageTurn.measuring;
    pageTurn.measuring = {
      page: page,
      target: left,
      start: now,
      width: viewportSize().width,
      // A turn that retargets a scroll still in flight keeps that scroll's
      // velocity, so its duration is not the one a chapter turn should copy.
      valid: !running || now - running.start > 1500,
    };
  }

  function finishPageTurnMeasure() {
    const measure = pageTurn.measuring;
    if (!measure) return;
    if (Math.abs(scroller().scrollLeft - measure.target) >= 1) return;
    pageTurn.measuring = null;
    const elapsed = performance.now() - measure.start;
    if (measure.valid && elapsed >= 100 && elapsed <= 1500) {
      pageTurn.duration = elapsed;
      pageTurn.width = measure.width;
    }
  }

  function scrollToPage(page, animate) {
    const size = viewportSize();
    const left = page * size.width;
    if (animate && state.settings.pageAnimation) {
      startPageTurnMeasure(left, page);
      scroller().scrollTo({ left: left, behavior: 'smooth' });
    } else {
      cancelPageTurn();
      scroller().scrollTo({ left: left, behavior: 'auto' });
    }
    state.page = page;
    post('pages', {
      chapterIndex: state.index,
      page: displayPage(),
      pages: state.pages,
    });
    reportProgress(true);
  }

  // `scrollIntoView` can stop at the left edge of a narrow anchor instead of
  // the start of the page it sits on. Snap to the nearest whole page so the
  // paginated layout never shows two half-pages.
  function alignBookPage() {
    if (!isBook()) return;
    const width = Math.max(1, viewportSize().width);
    const pages = Math.max(1, Math.ceil(content().scrollWidth / width));
    state.pages = pages;
    updatePageEnd();
    cancelPageTurn();
    const page = clamp(Math.round(scroller().scrollLeft / width), 0, pages - 1);
    state.page = page;
    scroller().scrollLeft = page * width;
    post('pages', {
      chapterIndex: state.index,
      page: displayPage(),
      pages: state.pages,
    });
  }

  function nextPage() {
    finishChapterTurn();
    if (!isBook()) {
      const size = viewportSize();
      scroller().scrollBy({ top: size.height * 0.92, behavior: 'smooth' });
      return;
    }
    if (state.page + 1 < state.pages) {
      scrollToPage(state.page + 1, true);
    } else {
      post('atEnd', { chapterIndex: state.index });
    }
  }

  function prevPage() {
    finishChapterTurn();
    if (!isBook()) {
      const size = viewportSize();
      scroller().scrollBy({ top: -size.height * 0.92, behavior: 'smooth' });
      return;
    }
    if (state.page > 0) {
      scrollToPage(state.page - 1, true);
    } else {
      post('atStart', { chapterIndex: state.index });
    }
  }

  function findIdIn(scope, id) {
    if (!scope || !id || id.indexOf('folio-') === 0) return null;
    return (
      Array.prototype.slice
        .call(scope.querySelectorAll('[id]'))
        .find(function (el) {
          return el.id === id;
        }) || null
    );
  }

  // Scroll mode keeps up to three chapters in one column, and appending,
  // prepending, trimming or reflowing them moves every offset. A position is
  // therefore restored relative to its own chapter rather than as an absolute
  // `scrollTop`. Returns false when that chapter is not on the page.
  function scrollToChapterPosition(index, progress, element) {
    const section = sectionFor(index);
    if (!section) return false;
    const target = findIdIn(section, element);
    if (target) {
      target.scrollIntoView({ block: 'start', behavior: 'auto' });
      return true;
    }
    const p = clamp(Number(progress) || 0, 0, 1);
    const range = Math.max(0, section.offsetHeight - viewportSize().height);
    scroller().scrollTop = section.offsetTop + p * range;
    return true;
  }

  function goToProgress(progress, element) {
    const p = clamp(Number(progress) || 0, 0, 1);
    if (element && element.indexOf('folio-') !== 0) {
      // Ids can be repeated by different chapters, so only accept an anchor
      // from the section that is on screen and only if it really is there.
      const scope = currentSection() || content();
      const target = scope
        ? Array.prototype.slice
            .call(scope.querySelectorAll('[id]'))
            .find(function (el) {
              return el.id === element;
            })
        : null;
      if (target && content().contains(target)) {
        target.scrollIntoView({ block: 'start', behavior: 'auto' });
        if (isBook()) {
          computeLayout();
          alignBookPage();
        } else {
          computeLayout();
        }
        reportProgress(true);
        return;
      }
    }
    if (isBook()) {
      const page = Math.round(p * Math.max(0, state.pages - 1));
      scrollToPage(page, false);
    } else {
      const el = currentSection();
      if (!el) return;
      const range = Math.max(0, el.offsetHeight - viewportSize().height);
      scroller().scrollTop = el.offsetTop + p * range;
      reportProgress(true);
    }
  }

  function clearContent() {
    invalidateLayout();
    content().innerHTML = '';
    head().innerHTML = '';
    state.index = -1;
    state.loadedStart = -1;
    state.loadedEnd = -1;
    state.hasPrev = false;
    state.hasNext = false;
    state.section = null;
    state.page = isBook() ? 0 : 1;
    state.pages = 1;
    state.lastNeed = null;
    // A new chapter restores its own position; a resize that started before
    // it must not move it back to the previous chapter's anchor.
    state.position = null;
    state.resizeAnchor = null;
    cancelPageTurn();
  }

  /* ── Chapter turns ───────────────────────────────────────────────── */

  // Turning past the last (or first) page of a chapter replaces the whole
  // document, so the smooth scroll used for other page turns has nothing to
  // animate. Instead, the outgoing chapter is moved into an overlay that
  // shows the page the reader was on, the incoming chapter is hidden while it
  // loads, and both then slide by one page like a normal turn.
  const TURN_TIMEOUT = 5000;
  const chapterTurn = {
    overlay: null,
    direction: 0,
    animations: [],
    timer: 0,
  };

  function beginChapterTurn(direction) {
    // A second turn that arrives before the first one started keeps the page
    // the reader is actually looking at; the half-loaded chapter in between
    // was never visible.
    if (chapterTurn.overlay && chapterTurn.animations.length === 0) {
      chapterTurn.direction = direction;
      return;
    }
    finishChapterTurn();
    const old = content();
    const scroll = scroller();
    const parent = viewport();
    if (!old || !scroll || !parent || sections().length === 0) return;

    const overlay = document.createElement('div');
    overlay.id = 'folio-turn';
    overlay.setAttribute('aria-hidden', 'true');
    // The outgoing chapter keeps its scoped styles until the turn ends.
    Array.prototype.slice.call(head().children).forEach(function (style) {
      style.remove();
      overlay.appendChild(style);
    });
    // The overlay is not a scroll container, so the page offset becomes a
    // transform. The element keeps its id so the reader's `#folio-content`
    // rules still lay it out; the fresh element is inserted before the
    // overlay in tree order, so `getElementById` returns the fresh one.
    const left = scroll.scrollLeft;
    const fresh = document.createElement('div');
    fresh.id = 'folio-content';
    scroll.insertBefore(fresh, old);
    old.remove();
    old.style.transform = 'translateX(' + -left + 'px)';
    overlay.appendChild(old);
    parent.appendChild(overlay);
    // Hidden, not moved: positions measured while the chapter is restored
    // must not include an animation offset.
    scroll.style.opacity = '0';

    chapterTurn.overlay = overlay;
    chapterTurn.direction = direction;
    chapterTurn.animations = [];
    // Never leave the reader hidden if the incoming chapter is lost.
    chapterTurn.timer = setTimeout(finishChapterTurn, TURN_TIMEOUT);
  }

  function runChapterTurn() {
    const overlay = chapterTurn.overlay;
    if (!overlay || chapterTurn.animations.length > 0) return;
    const scroll = scroller();
    scroll.style.opacity = '';
    if (
      !isBook() ||
      typeof overlay.animate !== 'function' ||
      typeof scroll.animate !== 'function'
    ) {
      finishChapterTurn();
      return;
    }
    const width = viewportSize().width;
    const shift = chapterTurn.direction * width;
    // Chromium's smooth scroll uses the same ease-in-out curve.
    const timing = { duration: pageTurnDuration(), easing: 'ease-in-out' };
    const outgoing = overlay.animate(
      [
        { transform: 'translateX(0px)' },
        { transform: 'translateX(' + -shift + 'px)' },
      ],
      timing
    );
    const incoming = scroll.animate(
      [
        { transform: 'translateX(' + shift + 'px)' },
        { transform: 'translateX(0px)' },
      ],
      timing
    );
    chapterTurn.animations = [outgoing, incoming];
    incoming.onfinish = function () {
      if (chapterTurn.overlay === overlay) finishChapterTurn();
    };
  }

  function finishChapterTurn() {
    const overlay = chapterTurn.overlay;
    clearTimeout(chapterTurn.timer);
    chapterTurn.timer = 0;
    const animations = chapterTurn.animations;
    chapterTurn.overlay = null;
    chapterTurn.direction = 0;
    chapterTurn.animations = [];
    if (!overlay) return;
    animations.forEach(function (animation) {
      try {
        animation.cancel();
      } catch (e) {
        /* Already finished. */
      }
    });
    overlay.remove();
    const scroll = scroller();
    if (scroll) scroll.style.opacity = '';
    // Element positions measured during the slide include its offset.
    invalidateLayout();
  }

  function makeSection(payload) {
    const el = document.createElement('section');
    el.className = 'folio-chapter';
    el.setAttribute('data-folio-index', String(payload.index));
    el.setAttribute('data-folio-has-prev', payload.hasPrev ? '1' : '0');
    el.setAttribute('data-folio-has-next', payload.hasNext ? '1' : '0');
    if (payload.bodyClass) el.className += ' ' + payload.bodyClass;
    if (payload.bodyStyle) el.setAttribute('style', payload.bodyStyle);
    if (payload.language) el.setAttribute('lang', payload.language);
    // The section stands in for the chapter's <body>, so it takes the body's
    // writing direction (right-to-left books) and id (`body#id` rules).
    if (payload.direction === 'rtl' || payload.direction === 'ltr') {
      el.setAttribute('dir', payload.direction);
    }
    if (payload.bodyId && String(payload.bodyId).indexOf('folio-') !== 0) {
      el.id = String(payload.bodyId);
    }
    el.innerHTML = payload.html;
    return el;
  }

  function applyHead(payload) {
    head().innerHTML = '';
    mergeHead(payload);
  }

  // Each chapter's scoped CSS lives in its own marker element so trimming a
  // chapter can remove exactly its styles. Rebuilding `#folio-head` from
  // `innerHTML` on every append also re-parsed the whole head (O(n²)).
  function mergeHead(payload) {
    if (!payload.head) return;
    const index = String(payload.index);
    const existing = Array.prototype.slice
      .call(head().children)
      .find(function (el) {
        return el.getAttribute('data-folio-style-for') === index;
      });
    if (existing) return;
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-folio-style-for', index);
    wrapper.innerHTML = payload.head;
    head().appendChild(wrapper);
  }

  function removeHeadFor(index) {
    const marker = String(index);
    const existing = Array.prototype.slice
      .call(head().children)
      .find(function (el) {
        return el.getAttribute('data-folio-style-for') === marker;
      });
    if (existing) existing.remove();
  }

  // A chapter arrives in three steps (`startChapter`, one or more
  // `appendChapterHtml` calls, `endChapter`) so a very large chapter never has
  // to cross the JavaScript bridge as one huge string. `transferId` lets a
  // late chunk from an older transfer be dropped instead of being appended to
  // the newest one.
  const chapterTransfer = {
    id: 0,
    target: null,
    payload: null,
    html: '',
    element: null,
  };

  function makeEmptySection(payload) {
    return makeSection({
      index: payload.index,
      html: '',
      bodyClass: payload.bodyClass,
      bodyStyle: payload.bodyStyle,
      bodyId: payload.bodyId,
      language: payload.language,
      direction: payload.direction,
      hasPrev: payload.hasPrev,
      hasNext: payload.hasNext,
    });
  }

  function startChapter(payload) {
    const target =
      payload.target === 'append' || payload.target === 'prepend'
        ? payload.target
        : 'replace';

    // Append/prepend may only extend the range that is already on the page.
    // A stale `needChapter` from the previous scroll position must not insert
    // a chapter that is not adjacent to the newly loaded one.
    if (target === 'append' && payload.index !== state.loadedEnd + 1) return;
    if (target === 'prepend' && payload.index !== state.loadedStart - 1) return;

    chapterTransfer.id = payload.transferId == null ? 0 : Number(payload.transferId);
    chapterTransfer.target = target;
    chapterTransfer.payload = payload;
    chapterTransfer.html = '';
    chapterTransfer.element = null;
    chapterTransfer.started = performance.now();

    if (target === 'replace') {
      state.chapterToken += 1;
      state.pending = null;
      if (state.auto.running) pauseAutoScroll();
      const turn = Number(payload.turn) || 0;
      if (turn !== 0 && isBook() && state.settings.pageAnimation) {
        beginChapterTurn(turn > 0 ? 1 : -1);
      } else {
        finishChapterTurn();
      }
      clearContent();
      applyHead(payload);
      const el = makeEmptySection(payload);
      content().appendChild(el);
      state.index = payload.index;
      state.loadedStart = payload.index;
      state.loadedEnd = payload.index;
      state.hasPrev = !!payload.hasPrev;
      state.hasNext = !!payload.hasNext;
      state.section = el;
      scroller().scrollTop = 0;
      scroller().scrollLeft = 0;
      applyCssVariables();
      chapterTransfer.element = el;
      return;
    }

    // The chapter is already on the page (a duplicate request); ignore it.
    if (sectionFor(payload.index)) {
      chapterTransfer.target = null;
      return;
    }
    chapterTransfer.element = makeEmptySection(payload);
  }

  function appendChapterHtml(chunk, transferId) {
    if (!chapterTransfer.target) return;
    if (
      transferId != null &&
      Number(transferId) !== chapterTransfer.id
    ) {
      return;
    }
    chapterTransfer.html += chunk;
  }

  function endChapter(transferId) {
    if (transferId != null && Number(transferId) !== chapterTransfer.id) {
      return;
    }
    const target = chapterTransfer.target;
    const payload = chapterTransfer.payload;
    const el = chapterTransfer.element;
    const html = chapterTransfer.html;
    // Milliseconds since `startChapter` for each install step, reported with
    // `chapterReady` so a slow open can be traced from the host's log.
    const started = chapterTransfer.started || performance.now();
    const timing = { received: performance.now() - started };
    chapterTransfer.id = 0;
    chapterTransfer.target = null;
    chapterTransfer.payload = null;
    chapterTransfer.html = '';
    chapterTransfer.element = null;
    if (!target || !el) return;
    el.innerHTML = html;
    timing.parsed = performance.now() - started;
    invalidateLayout();
    // Measure before the first layout so pagination and progress restoration
    // use the normalised font size.
    normalizeSectionScale(el);
    timing.scaled = performance.now() - started;

    if (target === 'replace') {
      // A newer replace can start and finish before these frames run. The
      // token turns the older callback into a no-op instead of restoring the
      // previous chapter's position into the new one.
      const token = state.chapterToken;
      requestAnimationFrame(function () {
        timing.frame1 = performance.now() - started;
        requestAnimationFrame(function () {
          if (token !== state.chapterToken) return;
          timing.frame2 = performance.now() - started;
          computeLayout();
          timing.layout = performance.now() - started;
          if (payload.progress || payload.element) {
            goToProgress(payload.progress || 0, payload.element);
          }
          timing.restored = performance.now() - started;
          // Always leave a final progress event after the restore, so the host
          // never persists the position from before the jump.
          reportProgress(true);
          runChapterTurn();
          if (
            state.settings.autoStart &&
            !isBook() &&
            !state.auto.started
          ) {
            startAutoScroll();
          }
          Object.keys(timing).forEach(function (key) {
            timing[key] = Math.round(timing[key]);
          });
          post('chapterReady', {
            chapterIndex: payload.index,
            timing: timing,
            htmlLength: html.length,
            pages: state.pages,
          });
        });
      });
      return;
    }

    if (target === 'append') {
      content().appendChild(el);
      mergeHead(payload);
      normalizeSectionScale(el);
      syncLoadedRange();
      // If auto-scroll is running, let it continue into the new content.
      if (state.auto.running) {
        state.auto.pos = scroller().scrollTop;
        state.auto.written = state.auto.pos;
      }
      post('chapterAppended', { chapterIndex: payload.index });
      relayout(60);
      return;
    }

    const current = content().firstElementChild;
    const before = scroller().scrollHeight;
    content().insertBefore(el, current);
    mergeHead(payload);
    normalizeSectionScale(el);
    syncLoadedRange();
    if (!isBook()) {
      const delta = scroller().scrollHeight - before;
      scroller().scrollTop += delta;
      if (state.auto.running) {
        state.auto.pos += delta;
        state.auto.written = scroller().scrollTop;
      }
    }
    post('chapterPrepended', { chapterIndex: payload.index });
    relayout(60);
  }

  function setChapter(payload) {
    startChapter(payload);
    appendChapterHtml(payload.html || '', payload.transferId);
    endChapter(payload.transferId);
  }

  function appendChapter(payload) {
    startChapter(Object.assign({}, payload, { target: 'append' }));
    appendChapterHtml(payload.html || '', payload.transferId);
    endChapter(payload.transferId);
  }

  function prependChapter(payload) {
    startChapter(Object.assign({}, payload, { target: 'prepend' }));
    appendChapterHtml(payload.html || '', payload.transferId);
    endChapter(payload.transferId);
  }

  function applySettings(settings) {
    finishChapterTurn();
    cancelPageTurn();
    invalidateLayout();
    const previousMode = state.settings.mode;
    state.settings = Object.assign({}, state.settings, settings || {});
    state.auto.speed = Number(state.settings.scrollSpeed) || 40;
    setModeClass();
    applyCssVariables();
    // The section scale depends on the user's font size, so every loaded
    // chapter must be measured again before the new layout is computed.
    sections().forEach(normalizeSectionScale);
    if (isBook()) {
      pauseAutoScroll();
    } else {
      scroller().scrollLeft = 0;
    }
    // Compute immediately so a caller that restores progress right after this
    // call sees the new page count rather than the old one.
    computeLayout();
    if (previousMode !== state.settings.mode) {
      post('modeChanged', { mode: state.settings.mode });
    }
  }

  /* ── Automatic scrolling ─────────────────────────────────────────── */

  function startAutoScroll() {
    if (isBook() || state.auto.running) return;
    state.auto.running = true;
    state.auto.started = true;
    state.auto.stuckSince = null;
    state.auto.pos = scroller().scrollTop;
    state.auto.written = state.auto.pos;
    state.auto.last = performance.now();
    const step = function (now) {
      if (!state.auto.running) return;
      const dt = Math.min(120, Math.max(0, now - state.auto.last));
      state.auto.last = now;
      state.auto.pos += (state.auto.speed * dt) / 1000;
      const max = Math.max(0, scroller().scrollHeight - scroller().clientHeight);
      if (state.auto.pos >= max) {
        state.auto.pos = max;
        scroller().scrollTop = max;
        state.auto.written = max;
        if (!state.hasNext) {
          pauseAutoScroll();
          return;
        }
        if (state.auto.stuckSince == null) {
          state.auto.stuckSince = now;
        } else if (now - state.auto.stuckSince >= 5000) {
          pauseAutoScroll();
          return;
        }
        state.auto.raf = requestAnimationFrame(step);
        return;
      }
      state.auto.stuckSince = null;
      scroller().scrollTop = state.auto.pos;
      state.auto.written = state.auto.pos;
      state.auto.raf = requestAnimationFrame(step);
    };
    state.auto.raf = requestAnimationFrame(step);
    post('autoScroll', { running: true, speed: state.auto.speed });
  }

  function pauseAutoScroll() {
    if (!state.auto.running) return;
    state.auto.running = false;
    cancelAnimationFrame(state.auto.raf);
    state.auto.raf = 0;
    post('autoScroll', { running: false, speed: state.auto.speed });
  }

  function toggleAutoScroll() {
    if (state.auto.running) {
      pauseAutoScroll();
    } else {
      startAutoScroll();
    }
  }

  function setAutoScrollSpeed(speed) {
    state.auto.speed = clamp(Number(speed) || 40, 5, 300);
    state.settings.scrollSpeed = state.auto.speed;
    if (state.auto.running) state.auto.pos = scroller().scrollTop;
    post('autoScroll', { running: state.auto.running, speed: state.auto.speed });
  }

  /* ── User input ──────────────────────────────────────────────────── */

  // `a[href]` misses SVG anchors that only carry `xlink:href`, and both
  // pointer handling and click handling need the same answer.
  function linkAnchor(node) {
    const anchor = node && node.closest ? node.closest('a') : null;
    if (!anchor) return null;
    let href = anchor.getAttribute('href');
    if (!href) {
      href = anchor.getAttribute('xlink:href');
      if (!href && typeof anchor.getAttributeNS === 'function') {
        href = anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      }
      href = href || '';
    }
    if (!href) return null;
    anchor._folioHref = href;
    return anchor;
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    state.touch = {
      x: event.clientX,
      y: event.clientY,
      time: Date.now(),
      moved: false,
      // Only an anchor that actually points somewhere is a link. `<a id="x">`
      // is frequently used as a chapter marker and must keep page turns and
      // the menu working.
      onLink: !!linkAnchor(event.target),
    };
  }

  function onPointerMove(event) {
    const touch = state.touch;
    if (!touch || touch.moved) return;
    const dx = event.clientX - touch.x;
    const dy = event.clientY - touch.y;
    if (Math.sqrt(dx * dx + dy * dy) > 12) {
      touch.moved = true;
      // A real drag/scroll is manual input, so automatic scrolling pauses.
      if (state.auto.running) pauseAutoScroll();
    }
  }

  function onPointerUp(event) {
    const touch = state.touch;
    state.touch = null;
    if (!touch) return;
    const dx = event.clientX - touch.x;
    const dy = event.clientY - touch.y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    const elapsed = Date.now() - touch.time;

    if (distance > 12) {
      if (
        isBook() &&
        state.settings.swipe &&
        Math.abs(dx) > 46 &&
        Math.abs(dx) > Math.abs(dy) * 1.4
      ) {
        if (dx < 0) nextPage();
        else prevPage();
      }
      return;
    }

    if (touch.onLink || linkAnchor(event.target)) return;
    if (elapsed > 700) {
      post('toggleChrome');
      return;
    }

    const size = viewportSize();
    const x = event.clientX / Math.max(1, size.width);
    if (isBook() && state.settings.tapZones) {
      const zone = clamp(Number(state.settings.tapZoneWidth) || 30, 15, 45) / 100;
      if (x < zone) {
        prevPage();
      } else if (x > 1 - zone) {
        nextPage();
      } else {
        post('tapZone', { zone: 'middle' });
      }
      return;
    }

    if (!isBook() && state.settings.tapToStartStop) {
      toggleAutoScroll();
      return;
    }
    post('tapZone', { zone: 'middle' });
  }

  function onPointerCancel() {
    // The browser took over the gesture to pan the page. Drop the touch so
    // the matching pointerup cannot be mistaken for a tap, and stop scrolling
    // instead of fighting the native pan.
    state.touch = null;
    if (state.auto.running) pauseAutoScroll();
  }

  function onScroll() {
    if (!content()) return;
    if (isBook()) {
      finishPageTurnMeasure();
      const turn = pageTurnInFlight();
      const size = viewportSize();
      const page = clamp(
        turn
          ? turn.page
          : Math.round(scroller().scrollLeft / Math.max(1, size.width)),
        0,
        Math.max(0, state.pages - 1)
      );
      if (page !== state.page) {
        state.page = page;
        post('pages', {
          chapterIndex: state.index,
          page: displayPage(),
          pages: state.pages,
        });
      }
      reportProgress(false);
      return;
    }

    // A native pan moves the scroller away from the position the animation
    // wrote. Yield instead of fighting the next frame. Comparing with
    // `auto.pos` would be racy: it advances before the scroll event for the
    // previous write is delivered.
    if (
      state.auto.running &&
      Math.abs(scroller().scrollTop - state.auto.written) > 2
    ) {
      pauseAutoScroll();
    }

    const el = currentSection();
    if (el) {
      const index = Number(el.getAttribute('data-folio-index'));
      if (index !== state.index) {
        state.index = index;
        state.section = el;
        computeLayout();
      }
    }
    const size = viewportSize();
    const max = scroller().scrollHeight - scroller().clientHeight;
    if (
      state.hasNext &&
      !sectionFor(state.index + 1) &&
      scroller().scrollTop + size.height * 2.5 >= max
    ) {
      requestChapter(1, state.index);
    }
    if (
      state.hasPrev &&
      !sectionFor(state.index - 1) &&
      scroller().scrollTop < size.height * 1.2
    ) {
      requestChapter(-1, state.index);
    }
    reportProgress(false);
  }

  // Finds the element an in-chapter fragment points at.
  //
  // Ids are only unique inside one chapter, and scroll mode can keep several
  // chapters in the document at once. Looking up `document` directly made
  // `#note1` jump to a footnote in a different chapter.
  function findFragmentTarget(anchor, id) {
    const scope = anchor.closest('.folio-chapter') || currentSection();
    if (!scope) return null;
    if (scope.id === id) return scope;
    return (
      Array.prototype.slice
        .call(scope.querySelectorAll('[id]'))
        .find(function (el) {
          return el.id === id;
        }) || null
    );
  }

  function onLinkClick(event) {
    const anchor = linkAnchor(event.target);
    if (!anchor) return;
    const href = anchor._folioHref || '';
    if (!href) return;
    if (href.charAt(0) === '#') {
      let id = href.substring(1);
      try {
        id = decodeURIComponent(id);
      } catch (e) {
        /* Keep the raw id for malformed escapes. */
      }
      const target = findFragmentTarget(anchor, id);
      event.preventDefault();
      if (!target) return;
      // Remember where the reader was before following the footnote link, so
      // the link does not strand them at the end of the chapter.
      pushHistory();
      target.scrollIntoView({ block: 'start', behavior: 'auto' });
      if (isBook()) {
        computeLayout();
        alignBookPage();
      }
      reportProgress(true);
      return;
    }
    event.preventDefault();
    // Every non-fragment link is reported: Dart opens local files and shows a
    // message for web, mailto and tel links instead of failing silently. Dart
    // calls `pushHistory` itself once it knows the link opens a chapter; a
    // refused link must not leave a Back entry that goes nowhere.
    post('link', { href: href });
  }

  function onImageError(event) {
    const target = event.target;
    if (!target || !target.tagName) return;
    const tag = String(target.tagName).toLowerCase();
    if (tag !== 'img' && tag !== 'image') return;
    const src =
      target.getAttribute('src') ||
      target.getAttribute('href') ||
      target.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      '';
    if (state.missing.indexOf(src) === -1) {
      state.missing.push(src);
      post('missingImage', { src: src });
    }
    target.setAttribute('data-folio-missing-image', '');
  }

  // Images, stylesheets and fonts change the height of the column flow, so
  // pagination must be recomputed after each of them has loaded.
  function onResourceLoad(event) {
    const target = event.target;
    if (!target || !target.tagName) return;
    const tag = String(target.tagName).toLowerCase();
    if (
      tag === 'img' ||
      tag === 'image' ||
      tag === 'link' ||
      tag === 'style'
    ) {
      relayout(80);
    }
  }

  // Rotation, split-screen and a foldable unfolding resize the WebView in
  // place (the activity handles those config changes itself). The old
  // `scrollLeft`/`scrollTop` then points at a different place in the reflowed
  // text: in Book mode it is no longer a multiple of the page width, so two
  // half-pages showed until the next turn. The position from before the burst
  // is restored instead, by anchor or chapter-relative progress, once the
  // events stop.
  let resizeTimer = 0;
  function onResize() {
    finishChapterTurn();
    cancelPageTurn();
    invalidateLayout();
    // Books that size text with viewport units need a fresh measurement.
    sections().forEach(normalizeSectionScale);
    // Only the first event of a burst may capture the position: later events
    // (and scroll events the browser fires while clamping the offset) already
    // see the misaligned layout.
    if (!state.resizeAnchor && state.position) {
      state.resizeAnchor = state.position;
    }
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(restoreAfterResize, 120);
  }

  function restoreAfterResize() {
    resizeTimer = 0;
    const anchor = state.resizeAnchor;
    state.resizeAnchor = null;
    clearTimeout(layoutTimer);
    if (!anchor || !sectionFor(anchor.chapterIndex)) {
      computeLayout();
      if (isBook()) alignBookPage();
      return;
    }
    if (isBook()) {
      computeLayout();
      // Both branches end on a page boundary: an anchor is snapped with
      // `alignBookPage`, and a progress restore scrolls to a whole page.
      goToProgress(anchor.progress, anchor.element);
      return;
    }
    scrollToChapterPosition(anchor.chapterIndex, anchor.progress, anchor.element);
    computeLayout();
  }

  window.folio = {
    init: function (settings) {
      applySettings(settings);
      post('ready');
      relayout(0);
    },
    setSettings: applySettings,
    setFontFaces: setFontFaces,
    setChapter: setChapter,
    startChapter: startChapter,
    appendChapterHtml: appendChapterHtml,
    endChapter: endChapter,
    appendChapter: appendChapter,
    prependChapter: prependChapter,
    nextPage: nextPage,
    prevPage: prevPage,
    goBack: goBack,
    pushHistory: pushHistory,
    goToProgress: goToProgress,
    startAutoScroll: startAutoScroll,
    pauseAutoScroll: pauseAutoScroll,
    toggleAutoScroll: toggleAutoScroll,
    setAutoScrollSpeed: setAutoScrollSpeed,
    relayout: function () {
      relayout(0);
    },
    state: function () {
      return {
        mode: state.settings.mode,
        index: state.index,
        page: displayPage(),
        pages: state.pages,
        running: state.auto.running,
        speed: state.auto.speed,
      };
    },
  };

  document.addEventListener('pointerdown', onPointerDown, { passive: true });
  document.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('pointerup', onPointerUp, { passive: true });
  document.addEventListener('pointercancel', onPointerCancel, {
    passive: true,
  });
  document.addEventListener('click', onLinkClick, true);
  document.addEventListener('error', onImageError, true);
  document.addEventListener('load', onResourceLoad, true);
  scroller().addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize);
  document.addEventListener('gesturestart', function (e) {
    e.preventDefault();
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      relayout(0);
    });
  }
  relayout(0);
})();
