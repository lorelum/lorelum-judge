export const pretty = (value: unknown): string => JSON.stringify(value, null, 2) ?? "未知";

export function DisclosureView({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span>无</span>;
  if (Array.isArray(value)) {
    return value.length ? (
      <ul>
        {value.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Values have no local state.
          <li key={index}>
            <DisclosureView value={item} />
          </li>
        ))}
      </ul>
    ) : (
      <span>无</span>
    );
  }
  if (typeof value === "object") {
    return (
      <dl className="data-view">
        {Object.entries(value).map(([key, item]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>
              <DisclosureView value={item} />
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return <span className="data-value">{String(value)}</span>;
}
