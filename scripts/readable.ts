/** What people can't read or reach in a page, for the browser tests: text with too little contrast (WCAG 2, level AA), and controls without a name. */
export const UNREADABLE = `(() => {
  const out = []; const all = (r) => [...r.querySelectorAll('*')].flatMap((e) => [e, ...(e.shadowRoot ? all(e.shadowRoot) : [])]);
  const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgb = (s, under) => { cv.clearRect(0,0,1,1); if (under) { cv.fillStyle = under; cv.fillRect(0,0,1,1); } cv.fillStyle = s; cv.fillRect(0,0,1,1); return [...cv.getImageData(0,0,1,1).data]; };
  const lum = ([r,g,b]) => [r,g,b].map((v) => (v/=255) <= .03928 ? v/12.92 : ((v+.055)/1.055)**2.4).reduce((a,v,i) => a+v*[.2126,.7152,.0722][i],0);
  const up = (e) => e.parentElement ?? e.getRootNode().host;
  for (const e of all(document.body)) {
    if (!e.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ) continue;
    const b = e.getBoundingClientRect(); if (b.width === 0) continue; const cs = getComputedStyle(e);
    const what = e.tagName.toLowerCase() + '.' + (e.className?.baseVal ?? e.className) + ' ' + (e.textContent ?? '').trim().slice(0, 25);
    if (/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(e.tagName) && !(e.textContent.trim() || e.getAttribute('aria-label') || e.title || e.labels?.length || e.getAttribute('aria-labelledby'))) out.push('no name: ' + what + ' ' + e.id);
    if ([...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && !e.disabled) {
      const stack = []; for (let p = e; p; p = up(p)) stack.unshift(getComputedStyle(p).backgroundColor);
      let bg = 'white'; for (const s of stack) { const x = rgb(s, bg); bg = 'rgb(' + x.slice(0,3).join() + ')'; }
      const [a, z] = [lum(rgb(cs.color, bg)), lum(rgb(bg))].sort((x, y) => y - x); const ratio = (a+.05)/(z+.05);
      const big = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.6 && +cs.fontWeight >= 700);
      if (ratio < (big ? 3 : 4.5)) out.push('contrast ' + ratio.toFixed(2) + ': ' + what);
    }
  }
  return [...new Set(out)].slice(0, 25);
})()`;
