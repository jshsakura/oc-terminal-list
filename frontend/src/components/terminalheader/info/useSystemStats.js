/**
 * System stats as a snapshot: read once each time the view opens, then only when the
 * refresh button is pressed. No timer, so a view left open costs nothing. The pane info
 * panel and the home Monitor tab both use this, so they behave the same way.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { authHeaders } from '../../../utils/auth';
import { apiFetch } from '../../../utils/apiFetch';

const useSystemStats = (enabled) => {
  const [stats, setStats] = useState(null);
  const [error, setError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const fetchRef = useRef(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let aborted = false;
    const fetchOnce = async () => {
      setRefreshing(true);
      try {
        const res = await apiFetch('/api/system/stats', {
          headers: authHeaders(),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!aborted) { setStats(data); setError(false); }
      } catch {
        if (!aborted) setError(true);
      }
      finally {
        if (!aborted) setRefreshing(false);
      }
    };
    fetchRef.current = fetchOnce;
    fetchOnce();
    return () => {
      aborted = true;
      fetchRef.current = null;
    };
  }, [enabled]);
  const refresh = useCallback(() => { fetchRef.current?.(); }, []);
  return { stats, error, refresh, refreshing };
};

export default useSystemStats;
