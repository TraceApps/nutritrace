// The line across the top that says this is a demo.
import './bar.css';
import { APP } from './app.js';

export function showDemoBar() {
  const bar = document.createElement('div');
  bar.className = 'demo-bar';
  bar.setAttribute('role', 'note');
  bar.style.setProperty('--demo-accent', APP.accent);
  bar.innerHTML = `
    <span class="demo-bar-text"><b>Demo</b><span class="demo-bar-more"> Your changes stay in this browser.</span></span>
    <button type="button">Reset</button>
    <a href="https://github.com/TraceApps/${APP.key}" target="_blank" rel="noopener">Get ${APP.name}</a>`;
  bar.querySelector('button').addEventListener('click', () => {
    localStorage.removeItem('demo:seeded'); // main.js starts over
    location.hash = '#/';
    location.reload();
  });
  document.body.prepend(bar);
}
