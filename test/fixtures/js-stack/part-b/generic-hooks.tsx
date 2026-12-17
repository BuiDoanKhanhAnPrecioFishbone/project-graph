export function Component(requirements) {
  const memoized = useMemo<Result<Doc>>((value: string): Result<Doc> => value, []);
  const ref = useRef<Doc>(null);
  const label = (r: (typeof requirements)[number]): string => r.label;
  const get = (s, seen = new Set()) => seen.has(s) ? s : get(s, seen);
  return <div>{memoized.value}{ref.current}{label(requirements[0])}{get('value')}</div>;
}
