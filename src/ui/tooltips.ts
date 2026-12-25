import { init } from 'greatshot.css/src/greatshot.js';

let count = 0;

/**
 * Turns `title` attributes into the library's ET tooltips. Labels hold their tip themselves; anything else gets a wrapper,
 * which also makes tips work on disabled buttons.
 */
export function addTooltips(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('[title]').forEach((el) => {
    const tip = document.createElement('span');
    tip.setAttribute('role', 'tooltip');
    tip.id = `tip-${++count}`;
    tip.textContent = el.title;
    el.removeAttribute('title');
    let host = el;
    if (el instanceof HTMLLabelElement) {
      el.control?.setAttribute('aria-describedby', tip.id);
      // The tip describes the control; without this it would become part of its name.
      const name = el.querySelector('span');
      if (name) {
        name.id ||= `name-${count}`;
        el.control?.setAttribute('aria-labelledby', name.id);
      }
    } else {
      el.setAttribute('aria-describedby', tip.id);
      host = document.createElement('span');
      host.classList.add('tip');
      el.before(host);
      host.append(el);
    }
    host.classList.add('gs-tooltip');
    host.append(tip);
  });
  init(root);
}
