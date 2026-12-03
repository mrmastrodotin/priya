import { Chart, BarController, BarElement, CategoryScale, LinearScale, LineController, LineElement, PointElement, PieController, ArcElement, Legend, Tooltip, Title } from 'chart.js';
import { chartSpec, node } from './rich-schema';
import type { ChartSpec, EnhancementContext } from './rich-schema';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, LineController, LineElement, PointElement, PieController, ArcElement, Legend, Tooltip, Title);
const colors = ['#63e6d2', '#e8c48a', '#95b8e8', '#f294a5', '#bac6c0', '#b4a0d4'];

function render(host: HTMLElement, input: ChartSpec, context: EnhancementContext): void {
  const spec = chartSpec(input);
  if (!spec) throw new Error('Invalid chart data');
  if (!context.alive() || !host.isConnected) return;
  const figure = node('figure', 'rich-chart');
  const caption = node('figcaption', 'rich-figure-title', spec.title);
  const id = `rich-chart-${++sequence}`;
  caption.id = id;
  const plot = node('div', 'rich-chart-plot');
  const canvas = node('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-labelledby', id);
  canvas.setAttribute('aria-describedby', `${id}-description`);
  const description = node('p', 'rich-visually-hidden', `${spec.type} chart. Exact values are in the data table below.`);
  description.id = `${id}-description`;
  const details = node('details', 'rich-chart-data');
  details.append(node('summary', '', 'Chart data table'));
  const scroll = node('div', 'rich-table-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', `${spec.title} data, horizontally scrollable`);
  const table = node('table');
  table.append(node('caption', 'rich-visually-hidden', spec.title));
  const head = node('thead');
  const header = node('tr');
  for (const label of ['Label', ...spec.series.map(series => series.label)]) {
    const th = node('th', '', label);
    th.scope = 'col';
    header.append(th);
  }
  head.append(header);
  const body = node('tbody');
  for (const [index, label] of spec.labels.entries()) {
    const row = node('tr');
    const th = node('th', '', label);
    th.scope = 'row';
    row.append(th);
    for (const series of spec.series) row.append(node('td', '', String(series.values[index])));
    body.append(row);
  }
  table.append(head, body);
  scroll.append(table);
  details.append(scroll);
  plot.append(canvas);
  figure.append(caption, plot, description, details);
  host.replaceChildren(figure);
  let chart: Chart | undefined;
  try {
    // No model-provided options, plugins, callbacks or resource URLs reach Chart.js.
    if (!canvas.getContext('2d')) throw new Error('Canvas drawing unavailable');
    chart = new Chart(canvas, {
      type: spec.type,
      data: {
        labels: [...spec.labels],
        datasets: spec.series.map((series, index) => ({
          label: series.label,
          data: [...series.values],
          backgroundColor: spec.type === 'pie' ? spec.labels.map((_, i) => colors[i % colors.length]) : colors[index],
          borderColor: spec.type === 'pie' ? '#0a0d0c' : colors[index],
          borderWidth: spec.type === 'pie' ? 2 : 1.5,
          pointRadius: spec.labels.length > 40 ? 1 : 3,
          tension: 0,
          fill: false,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        color: '#c3cec9',
        font: { family: '"Segoe UI", system-ui, sans-serif' },
        plugins: {
          title: { display: false },
          legend: { display: spec.type === 'pie' || spec.series.length > 1, position: 'bottom', labels: { color: '#c3cec9', boxWidth: 12, padding: 16 } },
          tooltip: { backgroundColor: '#151a19', titleColor: '#e9efec', bodyColor: '#c3cec9', borderColor: '#2b3432', borderWidth: 1 },
        },
        scales: spec.type === 'pie' ? {} : {
          x: { ticks: { color: '#93a19a', maxRotation: 45, autoSkip: true }, grid: { color: '#1e2523' } },
          y: { beginAtZero: spec.type === 'bar', ticks: { color: '#93a19a' }, grid: { color: '#1e2523' } },
        },
      },
    });
    if (!context.alive() || !host.isConnected) { chart.destroy(); return; }
    context.onDispose(() => chart?.destroy());
  } catch (error) {
    chart?.destroy();
    Chart.getChart(canvas)?.destroy();
    // An exact accessible table remains useful even when canvas is unavailable.
    plot.remove();
    details.open = true;
    figure.insertBefore(node('p', 'rich-status', 'Chart drawing unavailable. The exact data is shown below.'), details);
    if (!(error instanceof Error)) throw error;
  }
}
let sequence = 0;
window.Priya = window.Priya || {};
window.Priya.RichChart = { render };
