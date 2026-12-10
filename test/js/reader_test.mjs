// Behaviour tests for the WebView reader shell. Run with:
//   node --test test/js/reader_test.mjs
//
// This is deliberately a small DOM stub rather than a browser dependency: the
// shell only needs ids, a handful of selectors, scrolling and postMessage.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  resolve(here, '../../assets/reader/reader.js'),
  'utf8'
);
const stylesheet = readFileSync(
  resolve(here, '../../assets/reader/reader.css'),
  'utf8'
);

const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

class ClassList {
  constructor(element) {
    this.element = element;
  }
  toggle(name, force) {
    const wanted = force === undefined ? !this.contains(name) : force;
    if (wanted) this.element._classes.add(name);
    else this.element._classes.delete(name);
    return wanted;
  }
  contains(name) {
    return this.element._classes.has(name);
  }
  add(...names) {
    names.forEach((name) => this.element._classes.add(name));
  }
  remove(...names) {
    names.forEach((name) => this.element._classes.delete(name));
  }
}

class Element {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag).toLowerCase();
    this._id = '';
    this._classes = new Set();
    this.attributes = {};
    this.children = [];
    this.parentElement = null;
    this.style = {
      properties: {},
      setProperty(name, value) {
        this.properties[name] = value;
      },
    };
    this.classList = new ClassList(this);
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 0;
    this.scrollWidth = 0;
    this.clientHeight = 0;
    this.clientWidth = 0;
    this.offsetTop = 0;
    this.offsetHeight = 0;
    this._html = '';
    this._textContent = null;
    this._fontSize = null;
    this._rect = { top: 0, bottom: 0, left: 0, right: 0 };
    this._listeners = new Map();
    this.onScrollIntoView = null;
  }
  get id() {
    return this._id;
  }
  set id(value) {
    this._id = String(value);
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(value) {
    this._html = String(value);
    this.children = [];
  }
  get textContent() {
    if (this._textContent !== null) return this._textContent;
    const own = this._html.replace(/<[^>]*>/g, '');
    return own + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this._textContent = String(value);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    child.parentElement = this;
    const index = this.children.indexOf(reference);
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = value;
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }
  querySelectorAll(selector) {
    const result = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (matches(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
  getBoundingClientRect() {
    return this._rect;
  }
  scrollTo(options) {
    if (options.left !== undefined) this.scrollLeft = options.left;
    if (options.top !== undefined) this.scrollTop = options.top;
  }
  scrollBy(options) {
    if (options.top !== undefined) this.scrollTop += options.top;
  }
  scrollIntoView() {
    if (this.onScrollIntoView) this.onScrollIntoView(this);
  }
  // Web Animations: records the call; a test finishes it with `onfinish`.
  animate(keyframes, timing) {
    const animation = {
      keyframes: JSON.parse(JSON.stringify(keyframes)),
      timing,
      cancelled: false,
      onfinish: null,
      cancel() {
        this.cancelled = true;
      },
    };
    this.animations = (this.animations || []).concat(animation);
    return animation;
  }
  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }
  dispatch(type, event) {
    for (const handler of this._listeners.get(type) || []) handler(event);
  }
}

function matches(element, rawSelector) {
  const selector = rawSelector.trim();
  if (selector === '*') return true;
  if (selector.startsWith('.')) {
    return element._classes.has(selector.slice(1));
  }
  if (selector === '[id]') return element._id !== '';
  if (selector.startsWith('#')) return element._id === selector.slice(1);
  const attribute = selector.match(/^([a-z0-9-]*)\[id="(.*)"\]$/i);
  if (attribute) {
    return (
      (attribute[1] === '' || element.localName === attribute[1]) &&
      element._id === attribute[2]
    );
  }
  // Attribute presence, e.g. `a[href]`.
  const presence = selector.match(/^([a-z0-9-]*)\[([a-z0-9:-]+)\]$/i);
  if (presence) {
    return (
      (presence[1] === '' || element.localName === presence[1]) &&
      Object.prototype.hasOwnProperty.call(element.attributes, presence[2])
    );
  }
  return element.localName === selector.toLowerCase();
}

function buildDocument() {
  const documentElement = new Element('html');
  const body = new Element('body');
  const viewport = new Element('div');
  const scroller = new Element('div');
  const content = new Element('div');
  const head = new Element('div');

  viewport.id = 'folio-viewport';
  scroller.id = 'folio-scroll';
  content.id = 'folio-content';
  head.id = 'folio-head';

  scroller.appendChild(content);
  viewport.appendChild(scroller);
  body.appendChild(viewport);
  body.appendChild(head);
  documentElement.appendChild(body);

  const listeners = new Map();
  const document = {
    documentElement,
    body,
    fonts: undefined,
    elementFromPoint: () => null,
    createElement: (tag) => new Element(tag),
    getElementById(id) {
      const found = documentElement.querySelectorAll('[id]').find(
        (element) => element.id === id
      );
      return found || null;
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    dispatch(type, event) {
      for (const handler of listeners.get(type) || []) handler(event);
    },
    querySelectorAll: (selector) => documentElement.querySelectorAll(selector),
  };
  return { document, viewport, scroller, content, head };
}

function loadReader({ deferFrames = false } = {}) {
  const { document, viewport, scroller, content, head } = buildDocument();
  const posts = [];
  const getComputedStyle = (element) => ({
    fontSize: `${element._fontSize == null ? 16 : element._fontSize}px`,
  });
  const windowListeners = new Map();
  const window = {
    innerWidth: 400,
    innerHeight: 600,
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(handler);
    },
    dispatch(type, event) {
      for (const handler of windowListeners.get(type) || []) handler(event);
    },
    getComputedStyle,
    flutter_inappwebview: {
      callHandler(name, payload) {
        posts.push(JSON.parse(JSON.stringify(payload)));
      },
    },
  };
  const frames = [];
  let nextFrameId = 0;
  const requestAnimationFrame = (callback) => {
    if (!deferFrames) {
      callback(performance.now());
      return 1;
    }
    nextFrameId += 1;
    frames.push({ id: nextFrameId, callback });
    return nextFrameId;
  };
  const cancelAnimationFrame = (id) => {
    if (!deferFrames) return;
    const index = frames.findIndex((frame) => frame.id === id);
    if (index >= 0) frames.splice(index, 1);
  };
  const context = vm.createContext({
    document,
    window,
    getComputedStyle,
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    performance,
    console,
  });
  vm.runInContext(source, context);
  return {
    document,
    window,
    viewport,
    scroller,
    content,
    head,
    posts,
    folio: window.folio,
    flushFrame(now = performance.now()) {
      const pending = frames.splice(0);
      for (const frame of pending) frame.callback(now);
    },
  };
}

function addSection(reader, { index = 0, top = 0, height = 1200 } = {}) {
  const section = reader.document.createElement('section');
  section.className = 'folio-chapter';
  section.setAttribute('data-folio-index', String(index));
  section.offsetTop = top;
  section.offsetHeight = height;
  section._rect = { top, bottom: top + height, left: 0, right: 400 };
  reader.content.appendChild(section);
  return section;
}

function lastProgress(posts) {
  return posts.filter((post) => post.type === 'progress').at(-1);
}

function clickEvent(target) {
  let prevented = false;
  return {
    target,
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
  };
}

function defaults(overrides = {}) {
  return Object.assign(
    {
      mode: 'scroll',
      fontSize: 18,
      lineHeight: 1.5,
      fontFamily: 'Georgia, serif',
      textAlign: 'justify',
      hyphenation: true,
      foreground: '#111',
      pageAnimation: false,
      tapZones: false,
      tapZoneWidth: 30,
      swipe: false,
      tapToStartStop: false,
      scrollSpeed: 40,
      autoStart: false,
    },
    overrides
  );
}

test('progress never reports an app-shell wrapper as the visible element', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  const section = addSection(reader);
  const paragraph = reader.document.createElement('p');
  paragraph._rect = { top: 100, bottom: 140, left: 0, right: 400 };
  section.appendChild(paragraph);
  const below = reader.document.createElement('h2');
  below.id = 'below-viewport';
  below._rect = { top: 700, bottom: 740, left: 0, right: 400 };
  section.appendChild(below);
  reader.document.elementFromPoint = () => paragraph;

  await wait(20);
  reader.posts.length = 0;
  reader.folio.relayout();
  await wait(20);

  const progress = lastProgress(reader.posts);
  assert.ok(progress, 'a progress event was posted');
  assert.equal(progress.element, null);
});

test('progress reports the first identified element inside the viewport', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  const section = addSection(reader);
  const earlier = reader.document.createElement('p');
  earlier._rect = { top: -200, bottom: -160, left: 0, right: 400 };
  section.appendChild(earlier);
  const visible = reader.document.createElement('h1');
  visible.id = 'chapter-heading';
  visible._rect = { top: 100, bottom: 140, left: 0, right: 400 };
  section.appendChild(visible);

  await wait(20);
  reader.posts.length = 0;
  reader.folio.relayout();
  await wait(20);

  assert.equal(lastProgress(reader.posts).element, 'chapter-heading');
});

test('font faces can be replaced without recreating the style element', async () => {
  const reader = loadReader();
  reader.folio.init(defaults());

  reader.folio.setFontFaces("@font-face{font-family:'Lora';}");
  const style = reader.document.getElementById('folio-font-faces');
  assert.ok(style, 'a font style element was created');
  assert.equal(style.textContent, "@font-face{font-family:'Lora';}");

  reader.folio.setFontFaces('/* next family */');
  assert.equal(
    reader.document.getElementById('folio-font-faces'),
    style,
    'the same element is reused'
  );
  assert.equal(style.textContent, '/* next family */');
  await wait(120);
});

test('font faces can be appended without replacing earlier rules', () => {
  const reader = loadReader();
  reader.folio.init(defaults());

  reader.folio.setFontFaces("@font-face{font-family:'Lora';}");
  reader.folio.setFontFaces("@font-face{font-family:'Noto Sans';}", true);

  assert.equal(
    reader.document.getElementById('folio-font-faces').textContent,
    "@font-face{font-family:'Lora';}@font-face{font-family:'Noto Sans';}"
  );
});

function addParagraph(reader, section, { size, text, childSize, childText } = {}) {
  const paragraph = reader.document.createElement('p');
  paragraph._fontSize = size;
  if (childSize != null) {
    const span = reader.document.createElement('span');
    span._fontSize = childSize;
    span.textContent = childText || text || '';
    paragraph.appendChild(span);
    // The stub does not parse innerHTML, so give the paragraph the text that
    // its descendant contributes.
    paragraph.textContent = span.textContent;
  } else {
    paragraph.textContent = text || '';
  }
  section.appendChild(paragraph);
  return paragraph;
}

test('a chapter is scaled so its body text matches the font size setting', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ fontSize: 18 }));

  // Dune-style markup: the publisher reduces the body to 0.75em and scales the
  // inline span back up with 1.33333em. Forcing the paragraph to 18px leaves
  // the span at 24px unless the whole chapter is normalised.
  const section = addSection(reader);
  section._fontSize = 18;
  addParagraph(reader, section, {
    size: 18,
    childSize: 24,
    childText: 'x'.repeat(1000),
  });

  reader.folio.setSettings({});

  assert.equal(
    section.style.properties['--folio-chapter-font-size'],
    '13.5px'
  );
});

test('a chapter whose text already matches the setting is left alone', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ fontSize: 18 }));

  const section = addSection(reader);
  section._fontSize = 18;
  addParagraph(reader, section, { size: 18, text: 'x'.repeat(1000) });

  reader.folio.setSettings({});

  assert.equal(section.style.properties['--folio-chapter-font-size'], '18px');
});

test('headings and small inline text do not decide the chapter scale', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ fontSize: 18 }));

  const section = addSection(reader);
  section._fontSize = 18;
  const heading = reader.document.createElement('h1');
  heading._fontSize = 36;
  heading.textContent = 'x'.repeat(5000);
  section.appendChild(heading);
  addParagraph(reader, section, { size: 18, text: 'x'.repeat(1000) });
  addParagraph(reader, section, {
    size: 18,
    childSize: 13.5,
    childText: 'x'.repeat(100),
  });

  reader.folio.setSettings({});

  assert.equal(section.style.properties['--folio-chapter-font-size'], '18px');
});

test('changing the font size rescales an already normalised chapter', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ fontSize: 18 }));

  const section = addSection(reader);
  section._fontSize = 18;
  addParagraph(reader, section, {
    size: 18,
    childSize: 24,
    childText: 'x'.repeat(1000),
  });
  reader.folio.setSettings({});
  assert.equal(
    section.style.properties['--folio-chapter-font-size'],
    '13.5px'
  );

  reader.folio.setSettings({ fontSize: 20 });

  assert.equal(section.style.properties['--folio-chapter-font-size'], '15px');
});

test('book restore ignores the shell id and uses the saved progress', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.content.scrollWidth = 800;
  reader.content.scrollHeight = 600;
  reader.folio.init(defaults({ mode: 'book' }));
  await wait(20);

  let scrolledToWrapper = false;
  reader.content.onScrollIntoView = () => {
    scrolledToWrapper = true;
  };
  reader.folio.goToProgress(0.5, 'folio-content');

  assert.equal(scrolledToWrapper, false);
  assert.equal(reader.scroller.scrollLeft, 400);
});

test('a footnote link scrolls to the note in its own chapter', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  const first = addSection(reader, { index: 0 });
  const anchor = reader.document.createElement('a');
  anchor.setAttribute('href', '#note1');
  first.appendChild(anchor);
  const firstNote = reader.document.createElement('aside');
  firstNote.setAttribute('id', 'note1');
  firstNote._rect = { top: 300, bottom: 340, left: 0, right: 400 };
  first.appendChild(firstNote);

  const second = addSection(reader, { index: 1, top: 1200, height: 1200 });
  const secondNote = reader.document.createElement('aside');
  secondNote.setAttribute('id', 'note1');
  secondNote._rect = { top: 1500, bottom: 1540, left: 0, right: 400 };
  second.appendChild(secondNote);

  let scrolledFirst = false;
  let scrolledSecond = false;
  firstNote.onScrollIntoView = () => {
    scrolledFirst = true;
  };
  secondNote.onScrollIntoView = () => {
    scrolledSecond = true;
  };

  reader.folio.relayout();
  await wait(5);

  const event = clickEvent(anchor);
  reader.document.dispatch('click', event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(scrolledFirst, true, 'the note in the same chapter is used');
  assert.equal(scrolledSecond, false, 'a note in another chapter is ignored');
  assert.ok(
    reader.posts.some((post) => post.type === 'history' && post.canGoBack === true),
    'the position before the jump is remembered'
  );
});

test('goBack returns to the position from before a footnote jump', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  const section = addSection(reader, { index: 0 });
  const anchor = reader.document.createElement('a');
  anchor.setAttribute('href', '#note1');
  section.appendChild(anchor);
  const note = reader.document.createElement('aside');
  note.setAttribute('id', 'note1');
  note._rect = { top: 900, bottom: 940, left: 0, right: 400 };
  section.appendChild(note);

  reader.scroller.scrollTop = 100;
  note.onScrollIntoView = () => {
    reader.scroller.scrollTop = 900;
  };

  reader.folio.relayout();
  await wait(5);

  reader.document.dispatch('click', clickEvent(anchor));
  assert.equal(reader.scroller.scrollTop, 900);

  reader.posts.length = 0;
  reader.folio.goBack();

  assert.equal(reader.scroller.scrollTop, 100);
  assert.ok(
    reader.posts.some(
      (post) => post.type === 'history' && post.canGoBack === false
    ),
    'the back button is hidden once the stack is empty'
  );
});

test('goBack across chapters asks Dart to restore the previous chapter', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  const section = addSection(reader, { index: 0 });
  const anchor = reader.document.createElement('a');
  anchor.setAttribute(
    'href',
    'file:///cache/book/OEBPS/text/ch2.xhtml#sec'
  );
  section.appendChild(anchor);

  reader.folio.relayout();
  await wait(5);

  reader.document.dispatch('click', clickEvent(anchor));
  assert.ok(reader.posts.some((post) => post.type === 'link'));
  // Dart records the position once it has found the target chapter.
  reader.folio.pushHistory();
  assert.ok(
    reader.posts.some((post) => post.type === 'history' && post.canGoBack === true)
  );

  reader.folio.setChapter({
    index: 1,
    html: '',
    head: '',
    hasPrev: true,
    hasNext: false,
  });
  await wait(20);

  reader.posts.length = 0;
  reader.folio.goBack();

  const restore = reader.posts.find((post) => post.type === 'restore');
  assert.ok(restore, 'asked Dart for the previous chapter');
  assert.equal(restore.chapterIndex, 0);
});

test('goBack with no history reports that Back can leave the book', () => {
  const reader = loadReader();
  reader.folio.init(defaults());
  reader.posts.length = 0;

  reader.folio.goBack();

  const history = reader.posts.filter((post) => post.type === 'history').at(-1);
  assert.ok(history, 'an empty goBack must still report history');
  assert.equal(history.canGoBack, false);
});

test('taps on an anchor without href still turn the page', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.folio.init(defaults());

  const section = addSection(reader, { index: 0 });
  const marker = reader.document.createElement('a');
  marker.setAttribute('id', 'chapter-marker');
  section.appendChild(marker);

  reader.posts.length = 0;
  const point = {
    target: marker,
    clientX: 200,
    clientY: 300,
    pointerType: 'touch',
    button: 0,
  };
  reader.document.dispatch('pointerdown', point);
  reader.document.dispatch('pointerup', point);

  assert.ok(
    reader.posts.some(
      (post) => post.type === 'tapZone' && post.zone === 'middle'
    ),
    'the tap was handled instead of being swallowed by the anchor'
  );
});

test('taps on an anchor with href do not turn the page', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.folio.init(defaults());

  const section = addSection(reader, { index: 0 });
  const link = reader.document.createElement('a');
  link.setAttribute('href', '#note1');
  section.appendChild(link);

  reader.posts.length = 0;
  const point = {
    target: link,
    clientX: 200,
    clientY: 300,
    pointerType: 'touch',
    button: 0,
  };
  reader.document.dispatch('pointerdown', point);
  reader.document.dispatch('pointerup', point);

  assert.equal(
    reader.posts.some((post) => post.type === 'tapZone'),
    false,
    'a real link keeps its own behaviour'
  );
});

test('scroll progress and restore use the same chapter range', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  addSection(reader, { index: 0, top: 0, height: 1200 });
  reader.folio.relayout();
  await wait(20);

  // The chapter can scroll exactly 1200 - 600 pixels, so the bottom must be
  // progress 1.0 rather than 0.5.
  reader.scroller.scrollTop = 600;
  reader.posts.length = 0;
  reader.folio.relayout();
  await wait(20);
  assert.equal(lastProgress(reader.posts).progress, 1);

  reader.folio.goToProgress(0.25);
  assert.equal(reader.scroller.scrollTop, 150);

  reader.folio.goToProgress(1);
  assert.equal(reader.scroller.scrollTop, 600);
});

test('a book anchor jump snaps to a whole page', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.content.scrollWidth = 1200;
  reader.content.scrollHeight = 600;
  reader.folio.init(defaults({ mode: 'book' }));
  await wait(20);

  const section = addSection(reader, { index: 0 });
  const target = reader.document.createElement('span');
  target.id = 'sec';
  target.onScrollIntoView = () => {
    // A narrow anchor leaves the scroller between two pages.
    reader.scroller.scrollLeft = 250;
  };
  section.appendChild(target);

  reader.folio.relayout();
  await wait(20);
  reader.posts.length = 0;
  reader.folio.goToProgress(0, 'sec');

  assert.equal(reader.scroller.scrollLeft, 400);
  const pages = reader.posts.filter((post) => post.type === 'pages').at(-1);
  assert.equal(pages.pages, 3);
});

test('needChapter is debounced while the chapter is still loading', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());
  reader.folio.setChapter({
    index: 0,
    html: '',
    head: '',
    hasPrev: false,
    hasNext: true,
  });
  await wait(300);

  reader.scroller.scrollHeight = 1800;
  reader.scroller.clientHeight = 600;
  reader.scroller.scrollTop = 1200;
  reader.posts.length = 0;

  reader.scroller.dispatch('scroll', {});
  assert.equal(
    reader.posts.filter((post) => post.type === 'needChapter').length,
    1,
    'the first edge crossing asks for the next chapter'
  );
  reader.scroller.dispatch('scroll', {});
  assert.equal(
    reader.posts.filter((post) => post.type === 'needChapter').length,
    1,
    'a second scroll event does not repeat the request'
  );

  await wait(300);
  reader.scroller.dispatch('scroll', {});
  assert.equal(
    reader.posts.filter((post) => post.type === 'needChapter').length,
    2,
    'the request can be retried after the debounce window'
  );
});

test('the last scroll position is reported inside the throttle window', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());
  reader.folio.setChapter({
    index: 0,
    html: '',
    head: '',
    hasPrev: false,
    hasNext: false,
  });
  await wait(20);

  const section = reader.content.firstElementChild;
  section.offsetHeight = 1200;
  reader.scroller.scrollHeight = 1200;
  reader.scroller.clientHeight = 600;
  reader.posts.length = 0;

  reader.scroller.scrollTop = 100;
  reader.scroller.dispatch('scroll', {});
  reader.scroller.scrollTop = 500;
  reader.scroller.dispatch('scroll', {});
  assert.equal(
    reader.posts.filter((post) => post.type === 'progress').length,
    0,
    'the first two events are still throttled'
  );

  await wait(150);
  const progress = lastProgress(reader.posts);
  assert.ok(progress, 'the trailing timer posted the final position');
  assert.ok(progress.progress > 0.8);
});

test('a chapter can be streamed in chunks without losing html', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());
  reader.posts.length = 0;

  reader.folio.startChapter({
    index: 0,
    head: '',
    hasPrev: false,
    hasNext: false,
    bodyClass: 'note',
    language: 'it',
  });
  reader.folio.appendChapterHtml('<p>Hello ');
  reader.folio.appendChapterHtml('world</p>');
  reader.folio.endChapter();
  await wait(20);

  const section = reader.content.querySelectorAll('.folio-chapter')[0];
  assert.equal(section.innerHTML, '<p>Hello world</p>');
  assert.equal(section.className, 'folio-chapter note');
  assert.equal(section.getAttribute('lang'), 'it');
  assert.ok(
    reader.posts.some(
      (post) => post.type === 'chapterReady' && post.chapterIndex === 0
    ),
    'the chapter is announced once it is complete'
  );
});

test('CSS hyphenation follows both the switch and justified text', async () => {
  const reader = loadReader();
  reader.folio.init(defaults({ hyphenation: true, textAlign: 'justify' }));
  const root = reader.document.documentElement;
  assert.equal(root.style.properties['--folio-hyphens'], 'auto');

  reader.folio.setSettings({ hyphenation: false, textAlign: 'justify' });
  assert.equal(root.style.properties['--folio-hyphens'], 'manual');

  reader.folio.setSettings({ hyphenation: true, textAlign: 'left' });
  assert.equal(
    root.style.properties['--folio-hyphens'],
    'manual',
    'left-aligned text is never hyphenated'
  );
});

test('the page margin is exposed to CSS', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ margin: 20 }));
  const root = reader.document.documentElement;
  assert.equal(root.style.properties['--folio-margin'], '20px');

  reader.folio.setSettings({ margin: 32 });
  assert.equal(root.style.properties['--folio-margin'], '32px');
});

test('no progress is posted before the first chapter is installed', async () => {
  const { folio, posts } = loadReader();

  folio.init({ mode: 'scroll' });
  await wait(80);

  assert.deepEqual(
    posts.filter((post) => post.type === 'progress'),
    []
  );
});

test('progress is posted again once a chapter is installed', async () => {
  const { folio, posts } = loadReader();

  folio.init({ mode: 'scroll' });
  await wait(40);
  folio.setChapter({ index: 0, html: '<p>Hello</p>', hasNext: false });
  await wait(40);

  const progress = posts.filter((post) => post.type === 'progress');
  assert.ok(progress.length > 0);
  assert.equal(progress[progress.length - 1].chapterIndex, 0);
});

test('overlapping chapter transfers never corrupt each other', async () => {
  const { folio, document, content } = loadReader();

  folio.startChapter({ index: 20, transferId: 1 });
  folio.appendChapterHtml('<p id="a">CHAPTER-20-part-1</p>', 1);

  // A stale append for chapter 6 arrives while chapter 20 is still streaming.
  folio.startChapter({
    index: 6,
    target: 'append',
    transferId: 2,
    hasNext: true,
  });
  folio.appendChapterHtml('<p>CHAPTER-6-body</p>', 2);

  folio.appendChapterHtml('<p id="b">CHAPTER-20-part-2</p>', 1);
  folio.endChapter(1);
  folio.endChapter(2);

  const sections = document.querySelectorAll('.folio-chapter');
  const twenty = sections.find(
    (section) => section.getAttribute('data-folio-index') === '20'
  );
  const six = sections.find(
    (section) => section.getAttribute('data-folio-index') === '6'
  );

  assert.ok(twenty, 'chapter 20 must exist');
  assert.equal(
    twenty.innerHTML,
    '<p id="a">CHAPTER-20-part-1</p><p id="b">CHAPTER-20-part-2</p>'
  );
  assert.equal(six, undefined, 'a non-adjacent append must be rejected');
  assert.equal(content.children.length, 1);
});

test('a non-adjacent append is rejected even without transfer ids', () => {
  const { folio, document } = loadReader();

  folio.startChapter({ index: 4 });
  folio.endChapter();
  folio.startChapter({ index: 9, target: 'append' });
  folio.appendChapterHtml('<p>nine</p>');
  folio.endChapter();

  const indexes = document
    .querySelectorAll('.folio-chapter')
    .map((section) => section.getAttribute('data-folio-index'));
  assert.deepEqual(indexes, ['4']);
});

test('pushHistory records the current chapter for goBack', async () => {
  const { folio, posts } = loadReader();

  folio.setChapter({ index: 2, html: '<p>two</p>' });
  folio.pushHistory();

  const history = posts.filter((post) => post.type === 'history');
  assert.ok(history.length > 0);
  assert.equal(history[history.length - 1].canGoBack, true);
});

test('a mailto link is reported to Dart instead of being swallowed', () => {
  const { folio, document, content, posts } = loadReader();
  folio.setChapter({ index: 0, html: '<p>hi</p>' });

  const link = document.createElement('a');
  link.setAttribute('href', 'mailto:reader@example.com');
  content.appendChild(link);

  document.dispatch('click', { target: link, preventDefault() {} });

  const reported = posts.filter((post) => post.type === 'link');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].href, 'mailto:reader@example.com');
});

test('an SVG xlink:href anchor is treated as a link', () => {
  const { folio, document, content, posts } = loadReader();
  folio.setChapter({ index: 0, html: '<p>hi</p>' });

  const link = document.createElement('a');
  link.setAttribute('xlink:href', 'file:///book/ch2.xhtml');
  content.appendChild(link);

  document.dispatch('click', { target: link, preventDefault() {} });

  const reported = posts.filter((post) => post.type === 'link');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].href, 'file:///book/ch2.xhtml');
});

function addAnchor(reader, section, id, top) {
  const element = reader.document.createElement('p');
  element.id = id;
  element._rect = { top, bottom: top + 20, left: 0, right: 400 };
  section.appendChild(element);
  return element;
}

test('the id index is reused across reports in one layout', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  const section = addSection(reader);
  let rectCalls = 0;
  for (let index = 0; index < 400; index += 1) {
    // Put the first visible anchor far down the chapter so a linear walk from
    // the top measures every earlier anchor before it finds one on screen.
    const element = addAnchor(reader, section, `note-${index}`, (index - 200) * 10);
    const rect = element._rect;
    element.getBoundingClientRect = () => {
      rectCalls += 1;
      return rect;
    };
  }

  await wait(40);
  reader.posts.length = 0;
  rectCalls = 0;
  reader.folio.relayout();
  await wait(40);

  assert.ok(
    rectCalls < 40,
    `expected a cached id index, measured ${rectCalls} rects`
  );
});

test('chapter measurement stops after a bounded sample', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ fontSize: 18 }));

  const section = addSection(reader);
  section._fontSize = 18;
  for (let index = 0; index < 1200; index += 1) {
    addParagraph(reader, section, { size: 18, text: 'x'.repeat(20) });
  }

  let measured = 0;
  const original = reader.window.getComputedStyle;
  reader.window.getComputedStyle = (element) => {
    measured += 1;
    return original(element);
  };

  reader.folio.setSettings({});

  assert.ok(measured < 620, `measured ${measured} elements`);
});

test('an unchanged chapter is not measured twice', () => {
  const reader = loadReader();
  reader.folio.init(defaults({ fontSize: 18 }));

  const section = addSection(reader);
  section._fontSize = 18;
  for (let index = 0; index < 50; index += 1) {
    addParagraph(reader, section, { size: 18, text: 'x'.repeat(1000) });
  }
  reader.folio.setSettings({});

  let measured = 0;
  const original = reader.window.getComputedStyle;
  reader.window.getComputedStyle = (element) => {
    measured += 1;
    return original(element);
  };
  reader.folio.setSettings({});

  assert.equal(measured, 0, `re-measured ${measured} styles`);
});

test('a superseded replace does not restore or announce the old chapter', () => {
  const reader = loadReader({ deferFrames: true });
  const { folio, posts } = reader;

  folio.init(defaults());
  folio.setChapter({ index: 0, html: '<p>first</p>', hasNext: true });
  // Both replaces are installed before either restore frame runs.
  folio.setChapter({ index: 1, html: '<p>second</p>', hasNext: false });

  posts.length = 0;
  reader.flushFrame();
  reader.flushFrame();

  const ready = posts.filter((post) => post.type === 'chapterReady');
  assert.deepEqual(
    ready.map((post) => post.chapterIndex),
    [1]
  );
});

test('the scroll containers disable native scroll anchoring', () => {
  const block = (selector) => {
    const match = stylesheet.match(
      new RegExp(selector + '\\s*\\{[^}]*\\}')
    );
    assert.ok(match, `${selector} must exist in reader.css`);
    return match[0];
  };

  assert.match(block('#folio-scroll'), /overflow-anchor:\s*none/);
  assert.match(block('#folio-content'), /overflow-anchor:\s*none/);
});

test('a native scroll during auto-scroll pauses it', () => {
  const reader = loadReader({ deferFrames: true });
  const { folio, scroller } = reader;

  folio.init(defaults());
  addSection(reader, { index: 0, height: 3000 });
  scroller.clientHeight = 600;
  scroller.scrollHeight = 3000;

  folio.startAutoScroll();
  reader.flushFrame(0);
  reader.flushFrame(16);
  assert.equal(folio.state().running, true);
  assert.ok(scroller.scrollTop > 0);

  // A native pan moves the scroller; the animation must not drag it back.
  scroller.scrollTop += 120;
  scroller.dispatch('scroll', {});
  assert.equal(folio.state().running, false);

  const stoppedAt = scroller.scrollTop;
  reader.flushFrame(32);
  assert.equal(scroller.scrollTop, stoppedAt);
});

test('auto-scroll stops when the next chapter never arrives', () => {
  const reader = loadReader({ deferFrames: true });
  const { folio, scroller } = reader;

  folio.init(defaults());
  folio.setChapter({
    index: 0,
    html: '<p>last loaded</p>',
    hasNext: true,
  });
  scroller.clientHeight = 600;
  scroller.scrollHeight = 600;

  folio.startAutoScroll();
  reader.flushFrame(1000);
  assert.equal(folio.state().running, true);

  reader.flushFrame(7000);
  assert.equal(folio.state().running, false);
  assert.ok(
    reader.posts.some(
      (post) => post.type === 'autoScroll' && post.running === false
    ),
    'the chrome must be told that auto-scroll stopped'
  );
});

test('pointercancel clears the gesture and pauses auto-scroll', () => {
  const reader = loadReader({ deferFrames: true });
  const { folio, document, posts, scroller, content } = reader;

  folio.init(defaults());
  addSection(reader, { index: 0, height: 3000 });
  scroller.clientHeight = 600;
  scroller.scrollHeight = 3000;

  folio.startAutoScroll();
  reader.flushFrame(0);
  reader.flushFrame(16);
  assert.equal(folio.state().running, true);

  document.dispatch('pointerdown', {
    pointerType: 'touch',
    button: 0,
    clientX: 100,
    clientY: 100,
    target: content,
  });
  document.dispatch('pointercancel', {});
  assert.equal(folio.state().running, false);

  const posted = posts.length;
  document.dispatch('pointerup', {
    clientX: 100,
    clientY: 100,
    target: content,
  });
  assert.equal(posts.length, posted, 'a cancelled gesture is not a tap');
});

/* ── Scroll-mode chapter trimming ──────────────────────────────────── */

function sectionsOf(reader) {
  return reader.document.querySelectorAll('.folio-chapter');
}

function sectionIndexes(reader) {
  return sectionsOf(reader).map((section) =>
    Number(section.getAttribute('data-folio-index'))
  );
}

function placeSection(reader, index, top, height = 1200) {
  const section = sectionsOf(reader).find(
    (el) => Number(el.getAttribute('data-folio-index')) === index
  );
  assert.ok(section, `chapter ${index} is on the page`);
  section.offsetTop = top;
  section.offsetHeight = height;
  section._rect = { top, bottom: top + height, left: 0, right: 400 };
}

function scrollReader(reader) {
  return reader.scroller;
}

test('a chapter trimmed above the reader can be prepended again', () => {
  const reader = loadReader();
  const scroller = scrollReader(reader);
  scroller.clientHeight = 600;
  scroller.clientWidth = 400;
  reader.folio.init(defaults());

  reader.folio.startChapter({ index: 5, hasPrev: true, hasNext: true });
  reader.folio.endChapter();
  placeSection(reader, 5, 0);
  for (const index of [6, 7, 8]) {
    reader.folio.startChapter({
      index,
      target: 'append',
      hasPrev: true,
      hasNext: true,
    });
    reader.folio.endChapter();
    placeSection(reader, index, (index - 5) * 1200);
  }
  scroller.scrollHeight = 4800;

  // Reading into chapter 8 trims chapters 5 and 6.
  scroller.scrollTop = 3700;
  scroller.dispatch('scroll');
  assert.deepEqual(sectionIndexes(reader), [7, 8]);
  sectionIndexes(reader).forEach((index, position) => {
    placeSection(reader, index, position * 1200);
  });

  reader.posts.length = 0;
  scroller.scrollTop = 100;
  scroller.dispatch('scroll');
  assert.ok(
    reader.posts.some(
      (post) => post.type === 'needChapter' && post.direction === -1
    ),
    'the shell asks for the chapter above the trimmed range'
  );

  reader.folio.startChapter({
    index: 6,
    target: 'prepend',
    hasPrev: true,
    hasNext: true,
  });
  reader.folio.appendChapterHtml('<p>chapter six</p>');
  reader.folio.endChapter();
  assert.ok(
    sectionIndexes(reader).includes(6),
    'chapter 6 is prepended above chapter 7'
  );
});

test('a chapter trimmed below the reader can be appended again', () => {
  const reader = loadReader();
  const scroller = scrollReader(reader);
  scroller.clientHeight = 600;
  scroller.clientWidth = 400;
  reader.folio.init(defaults());

  reader.folio.startChapter({ index: 5, hasPrev: true, hasNext: true });
  reader.folio.endChapter();
  placeSection(reader, 5, 0);
  for (const index of [6, 7, 8, 9]) {
    reader.folio.startChapter({
      index,
      target: 'append',
      hasPrev: true,
      hasNext: true,
    });
    reader.folio.endChapter();
    placeSection(reader, index, (index - 5) * 1200);
  }
  scroller.scrollHeight = 6000;

  // Reading in chapter 6 trims chapters 8 and 9.
  scroller.scrollTop = 1300;
  scroller.dispatch('scroll');
  assert.deepEqual(sectionIndexes(reader), [5, 6, 7]);
  sectionIndexes(reader).forEach((index, position) => {
    placeSection(reader, index, position * 1200);
  });

  reader.folio.startChapter({
    index: 8,
    target: 'append',
    hasPrev: true,
    hasNext: true,
  });
  reader.folio.appendChapterHtml('<p>chapter eight</p>');
  reader.folio.endChapter();
  assert.ok(
    sectionIndexes(reader).includes(8),
    'chapter 8 is re-appended below chapter 7'
  );
});

test('trimming the first chapter restores the previous flag from the DOM', async () => {
  const reader = loadReader();
  const scroller = scrollReader(reader);
  scroller.clientHeight = 600;
  scroller.clientWidth = 400;
  reader.folio.init(defaults());

  // Build [0, 1, 2, 3] by prepending down from the last chapter, so the
  // shell's own `hasPrev` ends up false even though the first chapters on
  // the page are not the start of the book.
  reader.folio.startChapter({ index: 3, hasPrev: true, hasNext: false });
  reader.folio.endChapter();
  placeSection(reader, 3, 3600);
  for (const index of [2, 1, 0]) {
    reader.folio.startChapter({
      index,
      target: 'prepend',
      hasPrev: index > 0,
      hasNext: true,
    });
    reader.folio.endChapter();
    placeSection(reader, index, index * 1200);
  }
  scroller.scrollHeight = 4800;

  // A relayout trims chapters 0 and 1 because chapter 3 is visible.
  reader.folio.relayout();
  await wait(20);
  assert.deepEqual(sectionIndexes(reader), [2, 3]);
  sectionIndexes(reader).forEach((index, position) => {
    placeSection(reader, index, position * 1200);
  });
  scroller.scrollHeight = 2400;

  reader.posts.length = 0;
  scroller.scrollTop = 100;
  scroller.dispatch('scroll');
  assert.ok(
    reader.posts.some(
      (post) => post.type === 'needChapter' && post.direction === -1
    ),
    'chapter 1 can be requested again after chapter 0 was trimmed'
  );
});

test('trimming a chapter removes its scoped head styles', () => {
  const reader = loadReader();
  const scroller = reader.scroller;
  scroller.clientHeight = 600;
  scroller.clientWidth = 400;
  reader.folio.init(defaults());

  reader.folio.startChapter({
    index: 5,
    hasPrev: true,
    hasNext: true,
    head: '<style>chapter-five{color:red}</style>',
  });
  reader.folio.endChapter();
  placeSection(reader, 5, 0);
  for (const index of [6, 7, 8]) {
    reader.folio.startChapter({
      index,
      target: 'append',
      hasPrev: true,
      hasNext: true,
      head: `<style>chapter-${index}{color:blue}</style>`,
    });
    reader.folio.endChapter();
    placeSection(reader, index, (index - 5) * 1200);
  }
  scroller.scrollHeight = 4800;

  // Reading into chapter 8 trims chapters 5 and 6.
  scroller.scrollTop = 3700;
  scroller.dispatch('scroll');
  assert.deepEqual(sectionIndexes(reader), [7, 8]);

  const markers = reader.head.children.map((el) =>
    el.getAttribute('data-folio-style-for')
  );
  assert.deepEqual(markers, ['7', '8']);
  const css = reader.head.textContent;
  assert.ok(!css.includes('chapter-five'), 'trimmed chapter CSS is gone');
  assert.ok(!css.includes('chapter-6'), 'trimmed chapter CSS is gone');
  assert.ok(css.includes('chapter-7'), 'kept chapter CSS stays');
  assert.ok(css.includes('chapter-8'), 'kept chapter CSS stays');
});

test('a scroll chapter that fits the viewport reports full progress', async () => {
  const reader = loadReader();
  reader.scroller.clientHeight = 600;
  reader.scroller.clientWidth = 400;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());

  addSection(reader, { index: 0, top: 0, height: 320 });
  reader.posts.length = 0;
  reader.folio.relayout();
  await wait(20);

  assert.equal(lastProgress(reader.posts).progress, 1);
});

test('a single-page book chapter reports full progress', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.content.scrollWidth = 400;
  reader.content.scrollHeight = 600;
  reader.folio.init(defaults({ mode: 'book' }));

  reader.folio.startChapter({ index: 0, hasPrev: false, hasNext: false });
  reader.folio.endChapter();
  placeSection(reader, 0, 0, 500);
  reader.posts.length = 0;
  reader.folio.relayout();
  await wait(20);

  assert.equal(lastProgress(reader.posts).progress, 1);
});

test('a Book-mode resize keeps whole pages and the reading position', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.content.scrollWidth = 4000;
  reader.content.scrollHeight = 600;
  reader.folio.init(defaults({ mode: 'book' }));
  reader.folio.startChapter({ index: 0, hasPrev: false, hasNext: false });
  reader.folio.endChapter();
  await wait(20);

  // Page 7 of 10: progress 6/9.
  reader.folio.goToProgress(6 / 9);
  assert.equal(reader.scroller.scrollLeft, 2400);
  const before = lastProgress(reader.posts).progress;

  // Rotate to landscape: wider pages, so the same text needs fewer of them,
  // and the old scrollLeft is no longer a page boundary.
  reader.scroller.clientWidth = 700;
  reader.scroller._rect = { top: 0, bottom: 400, left: 0, right: 700 };
  reader.content.scrollWidth = 3500;
  reader.posts.length = 0;
  reader.window.dispatch('resize', {});
  // The browser clamps or keeps the old offset and reports a scroll while the
  // burst is still running; that position must not be saved.
  reader.scroller.dispatch('scroll', {});
  reader.window.dispatch('resize', {});
  await wait(200);

  assert.equal(reader.scroller.scrollLeft % 700, 0, 'no half-pages');
  const after = lastProgress(reader.posts);
  assert.ok(after, 'the restored position is reported');
  // 5 pages now: one page is 1/4 of the chapter.
  assert.ok(
    Math.abs(after.progress - before) <= 1 / 4,
    `progress ${after.progress} stays within a page of ${before}`
  );
  const saved = reader.posts.filter((post) => post.type === 'progress');
  assert.ok(
    saved.every((post) => Math.abs(post.progress - before) <= 1 / 4),
    'no misaligned position was reported during the burst'
  );
});

test('a Scroll-mode resize restores the position inside its chapter', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller.scrollHeight = 3000;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.folio.init(defaults());
  reader.folio.startChapter({ index: 0, hasPrev: false, hasNext: false });
  reader.folio.endChapter();
  placeSection(reader, 0, 0, 3000);
  reader.scroller.scrollTop = 1200;
  reader.folio.relayout();
  await wait(20);
  const before = lastProgress(reader.posts).progress;
  assert.equal(before, 0.5);

  // Wider text reflows to half the height; the old scrollTop would now be
  // near the end of the chapter.
  reader.scroller.clientWidth = 800;
  reader.scroller.clientHeight = 400;
  reader.scroller.scrollHeight = 1500;
  placeSection(reader, 0, 0, 1500);
  reader.window.dispatch('resize', {});
  await wait(200);

  assert.equal(reader.scroller.scrollTop, 550);
  assert.equal(lastProgress(reader.posts).progress, 0.5);
});

test('a chapter section carries the body direction and id', () => {
  const reader = loadReader();
  reader.folio.init(defaults());
  reader.folio.setChapter({
    index: 0,
    html: '<p>text</p>',
    direction: 'rtl',
    bodyId: 'b',
    hasPrev: false,
    hasNext: false,
  });
  const section = sectionsOf(reader)[0];
  assert.equal(section.getAttribute('dir'), 'rtl');
  assert.equal(section.id, 'b');

  reader.folio.setChapter({
    index: 1,
    html: '<p>text</p>',
    direction: 'sideways',
    bodyId: 'folio-content',
    hasPrev: true,
    hasNext: false,
  });
  const next = sectionsOf(reader)[0];
  assert.equal(next.getAttribute('dir'), null, 'unknown values are ignored');
  assert.equal(next.id, '', 'a shell id is never reused');
});

test('a file link leaves the history to Dart', async () => {
  const reader = loadReader();
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.folio.init(defaults());
  const section = addSection(reader, { index: 0 });
  const anchor = reader.document.createElement('a');
  anchor.setAttribute('href', 'file:///cache/book/OEBPS/images/plate.jpg');
  section.appendChild(anchor);
  reader.folio.relayout();
  await wait(5);
  reader.posts.length = 0;

  reader.document.dispatch('click', clickEvent(anchor));

  assert.ok(reader.posts.some((post) => post.type === 'link'));
  assert.ok(
    !reader.posts.some((post) => post.type === 'history'),
    'Dart may still refuse this link'
  );
  reader.posts.length = 0;
  reader.folio.goBack();
  const history = reader.posts.filter((post) => post.type === 'history').at(-1);
  assert.equal(history.canGoBack, false, 'nothing was recorded');
  assert.ok(!reader.posts.some((post) => post.type === 'restore'));
});

test('Scroll-mode Back restores inside the chapter after a prepend', () => {
  const reader = loadReader();
  const scroller = scrollReader(reader);
  scroller.clientHeight = 600;
  scroller.clientWidth = 400;
  reader.folio.init(defaults());

  reader.folio.startChapter({ index: 1, hasPrev: true, hasNext: false });
  reader.folio.endChapter();
  placeSection(reader, 1, 0, 1800);
  scroller.scrollHeight = 1800;
  // Halfway through chapter 1's scroll range; the book has no ids to anchor.
  scroller.scrollTop = 600;
  reader.folio.pushHistory();

  // Chapter 0 is prepended above, pushing chapter 1 down by 1000 px, and the
  // reader then jumps somewhere else.
  reader.folio.startChapter({
    index: 0,
    target: 'prepend',
    hasPrev: false,
    hasNext: true,
  });
  reader.folio.endChapter();
  placeSection(reader, 0, 0, 1000);
  placeSection(reader, 1, 1000, 1800);
  scroller.scrollHeight = 2800;
  scroller.scrollTop = 2200;

  reader.folio.goBack();

  // 1000 (chapter top) + 0.5 * (1800 - 600). The stale absolute offset, 600,
  // would land in chapter 0.
  assert.equal(scroller.scrollTop, 1600);
});

function bookReader(options) {
  const reader = loadReader(options);
  reader.scroller.clientWidth = 400;
  reader.scroller.clientHeight = 600;
  reader.scroller._rect = { top: 0, bottom: 600, left: 0, right: 400 };
  reader.content.scrollHeight = 600;
  return reader;
}

test('the last Book page can scroll to a whole page boundary', async () => {
  const reader = bookReader();
  // Three pages with a 16 px margin: the last column ends one margin short
  // of 1200 px, so without a marker the browser clamps the last page.
  reader.content.scrollWidth = 3 * 400 - 2 * 16;
  reader.folio.init(defaults({ mode: 'book', margin: 16 }));
  reader.folio.setChapter({ index: 0, html: '<p>text</p>', hasNext: true });
  await wait(20);

  const marker = reader.document.getElementById('folio-page-end');
  assert.ok(marker, 'the page-end marker exists');
  assert.equal(marker.parentElement, reader.scroller);
  assert.equal(marker.style.display, 'block');
  assert.equal(marker.style.left, '1199px');
  assert.match(
    stylesheet.match(/#folio-page-end\s*\{[^}]*\}/)[0],
    /position:\s*absolute/
  );

  reader.folio.setSettings({ mode: 'scroll' });
  assert.equal(marker.style.display, 'none');
});

test('turning past the last page slides to the next chapter', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({
    index: 0,
    html: '<p>first</p>',
    head: '<style>zero{}</style>',
    hasNext: true,
  });
  await wait(20);
  reader.folio.goToProgress(1);
  assert.equal(reader.scroller.scrollLeft, 400);

  reader.posts.length = 0;
  reader.folio.nextPage();
  assert.ok(reader.posts.some((post) => post.type === 'atEnd'));

  reader.folio.startChapter({ index: 1, hasPrev: true, hasNext: true, turn: 1 });
  const overlay = reader.document.getElementById('folio-turn');
  assert.ok(overlay, 'the outgoing page is kept on screen');
  assert.equal(overlay.parentElement, reader.viewport);
  assert.ok(overlay.contains(reader.content), 'the old chapter moved over');
  assert.equal(reader.content.style.transform, 'translateX(-400px)');
  assert.equal(
    reader.head.children.length,
    0,
    'the outgoing chapter styles left the head'
  );
  assert.ok(
    overlay.children.some(
      (child) => child.getAttribute('data-folio-style-for') === '0'
    ),
    'the outgoing chapter keeps its styles'
  );
  const fresh = reader.document.getElementById('folio-content');
  assert.notEqual(fresh, reader.content);
  assert.equal(fresh.parentElement, reader.scroller);
  assert.equal(reader.scroller.style.opacity, '0');

  reader.folio.appendChapterHtml('<p>second</p>');
  reader.folio.endChapter();

  assert.equal(reader.scroller.style.opacity, '');
  const [incoming] = reader.scroller.animations;
  assert.deepEqual(incoming.keyframes, [
    { transform: 'translateX(400px)' },
    { transform: 'translateX(0px)' },
  ]);
  assert.deepEqual(overlay.animations[0].keyframes, [
    { transform: 'translateX(0px)' },
    { transform: 'translateX(-400px)' },
  ]);

  incoming.onfinish();
  assert.equal(reader.document.getElementById('folio-turn'), null);
  assert.equal(fresh.parentElement, reader.scroller);
});

test('turning back slides the previous chapter in from the left', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 1, html: '<p>second</p>', hasPrev: true });
  await wait(20);

  reader.folio.setChapter({ index: 0, html: '<p>first</p>', turn: -1 });

  assert.deepEqual(reader.scroller.animations[0].keyframes, [
    { transform: 'translateX(-400px)' },
    { transform: 'translateX(0px)' },
  ]);
});

test('a chapter turn is not animated when page animation is off', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: false }));
  reader.folio.setChapter({ index: 0, html: '<p>first</p>', hasNext: true });
  await wait(20);

  reader.folio.setChapter({ index: 1, html: '<p>second</p>', turn: 1 });

  assert.equal(reader.document.getElementById('folio-turn'), null);
  assert.equal(reader.document.getElementById('folio-content'), reader.content);
  assert.equal(reader.scroller.animations, undefined);
});

test('a jump during a chapter turn shows the new chapter at once', async () => {
  const reader = bookReader({ deferFrames: true });
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 0, html: '<p>first</p>', hasNext: true });
  reader.flushFrame();
  reader.flushFrame();

  reader.folio.setChapter({ index: 1, html: '<p>second</p>', turn: 1 });
  assert.ok(reader.document.getElementById('folio-turn'));
  // A TOC jump replaces the chapter before the turn's frames run.
  reader.folio.setChapter({ index: 5, html: '<p>fifth</p>' });

  assert.equal(reader.document.getElementById('folio-turn'), null);
  assert.equal(reader.scroller.style.opacity, '');
});

test('a page turn during a chapter turn finishes the slide', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 0, html: '<p>first</p>', hasNext: true });
  await wait(20);
  reader.folio.setChapter({ index: 1, html: '<p>second</p>', turn: 1 });
  const [incoming] = reader.scroller.animations;

  reader.folio.nextPage();

  assert.equal(incoming.cancelled, true);
  assert.equal(reader.document.getElementById('folio-turn'), null);
});

test('a chapter turn lasts as long as Chromium scrolls one page', async () => {
  const reader = bookReader();
  reader.window.devicePixelRatio = 2.7;
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 0, html: '<p>first</p>', hasNext: true });
  await wait(20);

  reader.folio.setChapter({ index: 1, html: '<p>second</p>', turn: 1 });

  // A 400 px page at 2.7x is 1080 device pixels: sqrt(1080) / 60 s.
  const { timing } = reader.scroller.animations[0];
  assert.ok(
    Math.abs(timing.duration - (Math.sqrt(1080) / 60) * 1000) < 0.01,
    `duration ${timing.duration}`
  );
  assert.equal(timing.easing, 'ease-in-out');
});

test('a chapter turn copies the measured page-turn duration', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 800;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 0, html: '<p>first</p>', hasNext: true });
  await wait(20);

  // The stub jumps at once; the scroll event that reaches the target page
  // arrives when the smooth scroll would have ended.
  reader.folio.nextPage();
  assert.equal(reader.scroller.scrollLeft, 400);
  await wait(200);
  reader.scroller.dispatch('scroll', {});

  reader.folio.setChapter({ index: 1, html: '<p>second</p>', turn: 1 });

  const { duration } = reader.scroller.animations[0].timing;
  assert.ok(duration >= 195 && duration < 400, `duration ${duration}`);
});

test('the page counter does not flicker back during an animated turn', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 1200;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 0, html: '<p>text</p>', hasNext: true });
  await wait(20);
  // A smooth scroll moves over several frames instead of jumping.
  reader.scroller.scrollTo = () => {};

  reader.posts.length = 0;
  reader.folio.nextPage();
  for (const left of [40, 150, 260, 400]) {
    reader.scroller.scrollLeft = left;
    reader.scroller.dispatch('scroll', {});
  }
  // A relayout in the middle of a turn (an image finished loading) must not
  // read the half-way offset either.
  reader.folio.relayout();
  await wait(20);

  const pages = reader.posts
    .filter((post) => post.type === 'pages')
    .map((post) => post.page);
  assert.ok(pages.length > 0);
  assert.ok(
    pages.every((page) => page === 2),
    `the counter showed ${pages.join(', ')}`
  );
});

test('a turn that never lands stops pinning the page', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 1200;
  reader.folio.init(defaults({ mode: 'book', pageAnimation: true }));
  reader.folio.setChapter({ index: 0, html: '<p>text</p>', hasNext: true });
  await wait(20);
  reader.scroller.scrollTo = () => {};

  reader.folio.nextPage();
  // The turn is abandoned and the scroller stays on the first page.
  await wait(1600);
  reader.posts.length = 0;
  reader.scroller.dispatch('scroll', {});

  const pages = reader.posts.filter((post) => post.type === 'pages');
  assert.equal(pages.at(-1).page, 1);
});

test('chapterReady reports how long each install step took', async () => {
  const reader = bookReader();
  reader.content.scrollWidth = 1200;
  reader.folio.init(defaults({ mode: 'book' }));

  reader.folio.setChapter({ index: 2, html: '<p>text</p>', hasNext: true });

  const ready = reader.posts.find((post) => post.type === 'chapterReady');
  assert.deepEqual(Object.keys(ready.timing), [
    'received',
    'parsed',
    'scaled',
    'frame1',
    'frame2',
    'layout',
    'restored',
  ]);
  assert.ok(Object.values(ready.timing).every(Number.isInteger));
  assert.equal(ready.htmlLength, '<p>text</p>'.length);
  assert.equal(ready.pages, 3);
});
