import { useEffect, useRef } from 'react';
import { getAdminToken } from '../lib/api';

export interface MonitoringWsEvent {
  type: 'connected' | 'session_updated' | 'violation' | 'submitted' | 'reset';
  examId?: number;
  sessionId?: number;
  timestamp: string;
}

interface UseMonitoringSocketOptions {
  enabled: boolean;
  onEvent: (event: MonitoringWsEvent) => void;
  onReconnect?: () => void;
}

export function useMonitoringSocket({
  enabled,
  onEvent,
  onReconnect,
}: UseMonitoringSocketOptions) {
  const onEventRef = useRef(onEvent);
  const onReconnectRef = useRef(onReconnect);

  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    onReconnectRef.current = onReconnect;
  }, [onReconnect]);

  useEffect(() => {
    if (!enabled) return;
    const token = getAdminToken();
    if (!token) return;

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let hasConnectedOnce = false;

    const connect = () => {
      if (disposed) return;
      const latestToken = getAdminToken();
      if (!latestToken) return;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws/monitoring?token=${encodeURIComponent(latestToken)}`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        attempt = 0;
        if (hasConnectedOnce) {
          onReconnectRef.current?.();
        }
        hasConnectedOnce = true;
      };

      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as MonitoringWsEvent;
          if (parsed && parsed.type && parsed.type !== 'connected') {
            onEventRef.current(parsed);
          }
        } catch {
          // Ignore malformed payloads
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        attempt += 1;
        const delayMs = Math.min(1000 * Math.pow(1.6, attempt - 1), 5000);
        reconnectTimer = window.setTimeout(connect, delayMs);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (ws) {
        ws.close();
      }
    };
  }, [enabled]);
}
