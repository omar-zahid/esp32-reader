import { Tag, Tile } from '@carbon/react';

export function KpiTile({ label, icon: Icon, value, unit, caption, live }) {
  return (
    <Tile className="kpi">
      <div className="kpi__head">
        <span className="kpi__label">{label}</span>
        <Icon size={20} />
      </div>
      <div className="kpi__value">
        {value ?? '—'}
        {value != null && <span className="kpi__unit">{unit}</span>}
      </div>
      <div className="kpi__foot">
        <span className="kpi__caption">{caption}</span>
        {live && value == null && (
          <Tag type="red" size="sm">
            No reading
          </Tag>
        )}
      </div>
    </Tile>
  );
}

export function StatCard({ title, caption, tag, stats }) {
  return (
    <Tile className="card">
      <div className="card__head">
        <div>
          <h2 className="card__title">{title}</h2>
          <p className="card__caption">{caption}</p>
        </div>
        {tag && (
          <Tag type={tag.type} size="md">
            {tag.text}
          </Tag>
        )}
      </div>
      <dl className="stats">
        {stats.map(([label, value]) => (
          <div className="stats__item" key={label}>
            <dt>{label}</dt>
            <dd>{value ?? '—'}</dd>
          </div>
        ))}
      </dl>
    </Tile>
  );
}
