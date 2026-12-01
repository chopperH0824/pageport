import { closeHistory } from '@tiptap/pm/history';
import { Plugin } from '@tiptap/pm/state';
import { TableMap } from '@tiptap/pm/tables';
import { tableLayoutStyle } from '../server/table-layout.js';

const handleSize = 5;
const maxSize = 100000;

function edgeAt(view, event) {
  const cell = event.target.closest?.('td,th');
  const table = cell?.closest('table');
  const wrapper = table?.parentElement;
  if (!view.editable || !wrapper?.classList.contains('tableWrapper')) return null;

  const bounds = cell.getBoundingClientRect();
  const right = Math.abs(event.clientX - bounds.right);
  const left = Math.abs(event.clientX - bounds.left);
  const bottom = Math.abs(event.clientY - bounds.bottom);
  const top = Math.abs(event.clientY - bounds.top);
  const tableBounds = table.getBoundingClientRect();
  const columnDistance = Math.min(right, bounds.left > tableBounds.left + 1 ? left : Infinity);
  const rowDistance = Math.min(bottom, bounds.top > tableBounds.top + 1 ? top : Infinity);
  if (Math.min(columnDistance, rowDistance) > handleSize) return null;

  const pos = view.state.doc.resolve(view.posAtDOM(cell, 0));
  const tableDepth = pos.depth - 2;
  const node = pos.node(tableDepth);
  if (node?.type.spec.tableRole !== 'table') return null;
  const start = pos.start(tableDepth);
  const map = TableMap.get(node);
  const rect = map.findCell(pos.before(tableDepth + 2) - start);
  const column = columnDistance <= rowDistance;
  if (column) {
    const index = left < right && rect.left > 0 ? rect.left - 1 : rect.right - 1;
    return {table, wrapper, node, start, map, column, index, line: index < rect.left ? bounds.left : bounds.right};
  }
  const index = top < bottom && rect.top > 0 ? rect.top - 1 : rect.bottom - 1;
  return {table, wrapper, node, start, map, column, index, line: index < rect.top ? bounds.top : bounds.bottom};
}

function applySize(view, edge, size) {
  const {node, start, map, column, index} = edge;
  const tr = closeHistory(view.state.tr);
  if (column) {
    const widths = edge.widths.slice();
    widths[index] = size;
    for (const offset of new Set(map.map)) {
      const cell = node.nodeAt(offset);
      const {left, right} = map.findCell(offset);
      tr.setNodeMarkup(start + offset, undefined, {...cell.attrs, colwidth: widths.slice(left, right)});
    }
    const style = tableLayoutStyle(node.attrs.style)
      .split('; ').filter(part => part && !/^(width|table-layout):/.test(part));
    tr.setNodeMarkup(start - 1, undefined, {...node.attrs, style: [...style, 'table-layout: fixed'].join('; ')});
  } else {
    let offset = start;
    for (let row = 0; row < index; row++) offset += node.child(row).nodeSize;
    const row = node.child(index);
    const style = tableLayoutStyle(`${row.attrs.style || ''}; height: ${size}px`);
    tr.setNodeMarkup(offset, undefined, {...row.attrs, style});
  }
  view.dispatch(tr);
}

export function tableResize(cellMinWidth) {
  let guide, drag, stop;
  function clear(view) {
    guide?.remove();
    guide = null;
    delete view.dom.dataset.tableResize;
  }

  function show(view, edge, line) {
    const table = edge.table.getBoundingClientRect();
    const wrapper = edge.wrapper.getBoundingClientRect();
    const viewport = (view.dom.closest('.rich-document-scroll') || view.dom).getBoundingClientRect();
    const left = Math.max(table.left, wrapper.left, viewport.left);
    const right = Math.min(table.right, wrapper.right, viewport.right);
    const top = Math.max(table.top, wrapper.top, viewport.top);
    const bottom = Math.min(table.bottom, wrapper.bottom, viewport.bottom);
    view.dom.dataset.tableResize = edge.column ? 'column' : 'row';
    if (!guide) {
      guide = view.dom.ownerDocument.createElement('div');
      guide.className = 'table-resize-guide';
      view.dom.ownerDocument.body.append(guide);
    }
    Object.assign(guide.style, edge.column ? {
      left: `${Math.max(left, Math.min(wrapper.right - 2, viewport.right - 2, line - 1))}px`, top: `${top}px`,
      width: '2px', height: `${Math.max(0, bottom - top)}px`,
    } : {
      left: `${left}px`, top: `${Math.max(top, Math.min(viewport.bottom - 2, line - 1))}px`,
      width: `${Math.max(0, right - left)}px`, height: '2px',
    });
  }

  return new Plugin({
    view(view) {
      return {
        update() {
          if (drag && (!view.editable || drag.doc !== view.state.doc)) stop();
          if (!view.editable) clear(view);
        },
        destroy() { stop?.(); clear(view); },
      };
    },
    props: {
      handleDOMEvents: {
        pointermove(view, event) {
          if (drag) return false;
          const edge = edgeAt(view, event);
          if (edge) show(view, edge, edge.line);
          else clear(view);
          return false;
        },
        pointerleave(view) {
          if (!drag) clear(view);
          return false;
        },
        pointerdown(view, event) {
          if (drag || event.button !== 0 || !event.isPrimary) return false;
          const edge = edgeAt(view, event);
          if (!edge) return false;
          const {table, column, index, map} = edge;
          const widths = column ? Array.from(table.querySelectorAll(':scope > colgroup > col'), col =>
            Math.max(cellMinWidth, Math.round(col.getBoundingClientRect().width))) : [];
          if (column && widths.length !== map.width) return false;
          edge.widths = widths;
          const initial = column ? widths[index] : Math.round(table.rows[index].getBoundingClientRect().height);
          const coordinate = pointer => column ? pointer.clientX : pointer.clientY;
          const origin = coordinate(event);
          const size = pointer => Math.min(maxSize, Math.max(column ? cellMinWidth : 24,
            initial + Math.round(coordinate(pointer) - origin)));
          const win = view.dom.ownerDocument.defaultView;
          const controller = new AbortController();
          const options = {signal: controller.signal, capture: true};
          const pointerId = event.pointerId;
          event.preventDefault();
          drag = {doc: view.state.doc};
          stop = () => {
            controller.abort();
            drag = null;
            stop = null;
            clear(view);
          };
          show(view, edge, edge.line);
          win.addEventListener('pointermove', pointer => {
            if (pointer.pointerId === pointerId) show(view, edge, edge.line + size(pointer) - initial);
          }, options);
          win.addEventListener('pointerup', pointer => {
            if (pointer.pointerId !== pointerId) return;
            stop();
            if (view.editable && Math.abs(coordinate(pointer) - origin) >= 2 && size(pointer) !== initial) {
              applySize(view, edge, size(pointer));
            }
          }, options);
          win.addEventListener('pointercancel', stop, options);
          win.addEventListener('blur', stop, options);
          win.addEventListener('keydown', key => {
            if (key.key === 'Escape') {
              key.preventDefault();
              key.stopPropagation();
              stop();
            }
          }, options);
          return true;
        },
      },
    },
  });
}
