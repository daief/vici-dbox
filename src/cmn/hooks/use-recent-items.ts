import { useMemoizedFn } from 'ahooks';
import { useStorage } from './use-storage';

export function useRecentItems<T>(key: string, getKey: (item: T) => string, maxItems = 20) {
  const [items = [], setItems, isIniting] = useStorage<T[]>(key, []);

  const addItem = useMemoizedFn((item: T) => {
    setItems(previous => {
      const currentItems = previous || [];
      return [item, ...currentItems.filter(existing => getKey(existing) !== getKey(item))].slice(0, maxItems);
    });
  });

  const removeItem = useMemoizedFn((key: string) => {
    setItems(previous => (previous || []).filter(existing => getKey(existing) !== key));
  });

  return { items, addItem, removeItem, isIniting };
}
