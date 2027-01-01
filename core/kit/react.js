// The framework's one import of React (issue 556). The page moves from Lit to React one component at a time, and a
// component keeps its custom element while it does: reactElement() gives it the element app-root and the shells
// already address, drawing the React component into the element's own light DOM, so the token and app stylesheets
// reach it exactly as they reach a KitElement. Each property the element names is handed to the component as a prop
// of the same name, with host, the element itself, so emit() raises its events where a Lit parent listens for them.
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

export { createElement };
export { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

export function reactElement(Component, { properties = [], attributes = [] } = {}) {
  class ReactHost extends HTMLElement {
    // An attribute the element names is handed over as a prop of the same name, so a parent can write it in markup
    // (<app-menu dismiss="sort">) where a guard reads it.
    static observedAttributes = attributes;

    attributeChangedCallback(name, previous, value) {
      if (previous === value) return;
      this.reactProps = { ...this.reactProps, [name]: value };
      this.draw();
    }

    constructor() {
      super();
      this.reactProps = {};
      this.reactRoot = null;
    }

    connectedCallback() {
      if (!this.reactRoot) this.reactRoot = createRoot(this);
      this.draw();
    }

    // A move within the page disconnects and reconnects in one task, so the root is let go only once the element
    // has stayed out of the page past it.
    disconnectedCallback() {
      queueMicrotask(() => {
        if (this.isConnected || !this.reactRoot) return;
        this.reactRoot.unmount();
        this.reactRoot = null;
      });
    }

    draw() {
      // Drawn before this returns, as a Lit element's update is: a host that sets a property, or a script that reads the
      // element after the host's update, sees the new DOM rather than one React has still to schedule (issue 556).
      if (this.reactRoot) flushSync(() => this.reactRoot.render(createElement(Component, { ...this.reactProps, host: this })));
    }
  }
  for (const name of properties) {
    Object.defineProperty(ReactHost.prototype, name, {
      configurable: true,
      get() { return this.reactProps[name]; },
      set(value) {
        this.reactProps = { ...this.reactProps, [name]: value };
        this.draw();
      },
    });
  }
  return ReactHost;
}
