(() => {
  function viewport(bundle, full) {
    if (!bundle || !['initial', 'boss'].includes(bundle.stage)
      || !(bundle.image?.w > 0 && bundle.image?.h > 0)
      || !(bundle.grid?.cellPx > 0 && bundle.grid?.cellPy > 0)
      || !Array.isArray(bundle.cells)) return null;
    const lastColumn = full && bundle.stage === 'boss' ? bundle.grid.w - 3 : 10;
    const cells = bundle.cells.filter(cell => cell.row >= 2 && cell.row <= 6
      && cell.col >= 2 && cell.col <= lastColumn);
    if (!cells.length || cells.some(cell => !Number.isFinite(cell.px) || !Number.isFinite(cell.py))) return null;
    const width = bundle.grid.cellPx, height = bundle.grid.cellPy;
    const left = Math.min(...cells.map(cell => cell.px)) - width / 2;
    const top = Math.min(...cells.map(cell => cell.py)) - height / 2;
    return {
      left, top, width: Math.max(...cells.map(cell => cell.px)) + width / 2 - left,
      height: Math.max(...cells.map(cell => cell.py)) + height / 2 - top,
      cells, cellWidth: width, cellHeight: height,
    };
  }
  const api = { viewport, stage: state => state.round >= 14 ? 'boss' : 'initial' };
  if (typeof module !== 'undefined') module.exports = api;
  else window.Terrain = api;
})();
