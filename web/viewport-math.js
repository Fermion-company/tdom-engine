(function installTdomViewportMath(root) {
  const clampRatio = (value) => Math.max(0, Math.min(1, Number(value) || 0));

  const capturePageAnchor = ({ clientX, clientY, pageRect }) => {
    if (!pageRect || !(pageRect.width > 0) || !(pageRect.height > 0)) return null;
    return {
      clientX,
      clientY,
      xRatio: clampRatio((clientX - pageRect.left) / pageRect.width),
      yRatio: clampRatio((clientY - pageRect.top) / pageRect.height),
    };
  };

  const calculateAnchoredScroll = ({ scrollLeft, scrollTop, pageRect, anchor }) => ({
    left: scrollLeft + pageRect.left + anchor.xRatio * pageRect.width - anchor.clientX,
    top: scrollTop + pageRect.top + anchor.yRatio * pageRect.height - anchor.clientY,
  });

  // Intersection notifications and the host's viewport snapshot can straddle
  // a scroll. `required`: the sheets taken to be in view, [number, element]
  // in order; they are the viewport's when they are consecutive and neither
  // neighbour reaches into it.
  const sheetsCoverViewport = (required, viewport, pages) => {
    if (!required.length) return false;
    const first = required[0][0], last = required[required.length - 1][0];
    if (last - first + 1 !== required.length) return false;
    const before = pages.get(first - 1), after = pages.get(last + 1);
    return !(before && before.getBoundingClientRect().bottom > viewport.top ||
      after && after.getBoundingClientRect().top < viewport.bottom);
  };

  root.TdomViewportMath = Object.freeze({
    capturePageAnchor,
    calculateAnchoredScroll,
    sheetsCoverViewport,
  });
})(globalThis);
