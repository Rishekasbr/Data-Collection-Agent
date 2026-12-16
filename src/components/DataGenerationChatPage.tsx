import { useState, useEffect, useRef, useCallback } from 'react';
import {
  fetchConversations,
  saveConversation,
  deleteConversation,
  fetchMessages,
  saveMessage,
  type DataGenConversation,
  type DataGenMessage,
} from '../utils/supabaseClient';
import { PageContainer } from './PageContainer';
import { PageHeader } from './PageHeader';
import {
  DATA_COLLECTOR_WEBHOOK_URL,
  DATA_COLLECTOR_WEBHOOK_TEST_URL,
  WEBHOOK_TIMEOUT_MS,
  resolveWebhookUrl,
} from '../config';
import {
  IconMessageSquare,
  IconSend,
  IconSparkles,
  IconTrash,
  IconClock,
  IconFolder,
  IconWarning,
} from './Icons';

const CHAT_HISTORY_PREFIX = 'dc_chat_history:';
const COLLECTION_DONE_IDS_KEY = 'dc_collection_finished_msg_ids';
const ERROR_PREFIX = '⚠ **Data Collector Error:**';

/**
 * Formats message text while preserving line breaks, whitespace, and bullet-points.
 * Safely parses inline markdown bold (**bold**) and inline code (`code`).
 */
function renderFormattedMessage(text: string) {
  if (!text) return null;
  const parts = text.split(/(\*\*[^*]+?\*\*|`[^`]+?`)/g);
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

function readStoredHistory(convId: string): string | null {
  try {
    return localStorage.getItem(`${CHAT_HISTORY_PREFIX}${convId}`);
  } catch {
    return null;
  }
}

function writeStoredHistory(convId: string, history: string): void {
  try {
    localStorage.setItem(`${CHAT_HISTORY_PREFIX}${convId}`, history);
  } catch {
    // Ignore storage errors
  }
}

function removeStoredHistory(convId: string): void {
  try {
    localStorage.removeItem(`${CHAT_HISTORY_PREFIX}${convId}`);
  } catch {
    // Ignore storage errors
  }
}

function readCollectionDoneIds(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLECTION_DONE_IDS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function addCollectionDoneId(msgId: string): void {
  try {
    const ids = readCollectionDoneIds();
    ids.add(msgId);
    localStorage.setItem(COLLECTION_DONE_IDS_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // Ignore storage errors
  }
}

function sanitizeHistoryText(text: string): string {
  if (!text) return '';
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[removed]')
    .replace(
      /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,5}\)[\s.-]?\d{3,5}[\s.-]?\d{3,5}|\d{3,5}[\s.-]\d{3,5}[\s.-]\d{2,5}|\d{3,5}[\s-]\d{4,5})|\+\d{7,15}\b|\b\d{10,15}\b/g,
      '[removed]'
    );
}

function buildHistoryFromMessages(msgs: DataGenMessage[], convId?: string): string {
  const filtered = convId ? msgs.filter((m) => m.conversation_id === convId) : msgs;
  const sorted = [...filtered].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
  const lines: string[] = [];
  for (const m of sorted) {
    const content = (m.content || '').trim();
    if (!content) continue;
    if (m.role === 'user') {
      lines.push(`User: ${sanitizeHistoryText(content)}`);
    } else if (m.role === 'assistant') {
      if (content.startsWith(ERROR_PREFIX) || content.startsWith('⚠')) continue;
      lines.push(`Agent: ${sanitizeHistoryText(content)}`);
    }
  }
  return lines.join('\n');
}

function isConfirmationReply(text: string, priorMessages: DataGenMessage[], priorHistory = ''): boolean {
  const hasPriorAgent =
    priorMessages.some((m) => m.role === 'assistant' && !m.content.startsWith(ERROR_PREFIX) && !m.content.startsWith('⚠')) ||
    /(?:^|\n)Agent:\s+/i.test(priorHistory);
  if (!hasPriorAgent) return false;
  return /^(?:yes|yeah|yep|yup|y|ok|okay|sure|confirm|confirmed|go ahead|proceed|start|do it|please do|collect)(?:[\s!.,]|$)/i.test(
    text.trim()
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractPartsText(obj: Record<string, unknown>): string {
  const content = obj.content;
  if (!isPlainObject(content)) return '';
  const parts = content.parts;
  if (!Array.isArray(parts)) return '';
  const texts = parts
    .map((p) => (isPlainObject(p) && typeof p.text === 'string' ? p.text.trim() : ''))
    .filter(Boolean);
  return texts.join('\n\n');
}

function findFirstInJson<T>(
  node: unknown,
  matcher: (obj: Record<string, unknown>) => T | null,
  depth = 0
): T | null {
  if (depth > 20 || node == null) return null;

  if (typeof node === 'string') {
    const trimmed = node.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return findFirstInJson(JSON.parse(trimmed), matcher, depth + 1);
      } catch {
        return null;
      }
    }
    return null;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirstInJson(item, matcher, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }

  if (isPlainObject(node)) {
    const matched = matcher(node);
    if (matched !== null) return matched;
    for (const value of Object.values(node)) {
      const found = findFirstInJson(value, matcher, depth + 1);
      if (found !== null) return found;
    }
  }

  return null;
}

/**
 * Unwraps workflow execution responses, including:
 * - `{ success, executionId, result: { _responseData, items: [{ json }] }, status }`
 * - `{ reply }`, `[{ reply }]`, `{ items: [{ json: { reply } }] }`, `{ items: [{ json: { _responseData: { reply } } }] }`
 * - finished collection responses with `content.parts[0].text`
 */
function parseChatWebhookResponse(
  responseBody: unknown
): { kind: 'chat' | 'collection' | 'empty'; text: string } {
  if (responseBody == null) return { kind: 'empty', text: '' };

  let data: unknown = responseBody;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return { kind: 'empty', text: '' };
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        return { kind: 'chat', text: trimmed };
      }
    } else {
      return { kind: 'chat', text: trimmed };
    }
  }

  const dataObj = isPlainObject(data) ? data : null;
  const resultObj = dataObj && isPlainObject(dataObj.result) ? dataObj.result : null;
  const firstResultItem =
    resultObj && Array.isArray(resultObj.items) && isPlainObject(resultObj.items[0])
      ? resultObj.items[0]
      : null;

  const out = resultObj?._responseData ?? firstResultItem?.json ?? data;
  const first = Array.isArray(out) ? out[0] : out;

  if (typeof first === 'string') {
    const trimmed = first.trim();
    return trimmed ? { kind: 'chat', text: trimmed } : { kind: 'empty', text: '' };
  }

  if (isPlainObject(first)) {
    const firstStatus = typeof first.status === 'string' ? first.status.trim().toLowerCase() : '';
    const directReply = typeof first.reply === 'string' ? first.reply.trim() : '';
    if (directReply) {
      if (firstStatus === 'chat') {
        return { kind: 'chat', text: directReply };
      }
      const isDone = firstStatus === 'ready' || firstStatus === 'done' || firstStatus === 'completed';
      return { kind: isDone ? 'collection' : 'chat', text: directReply };
    }

    const directPartsText = extractPartsText(first);
    if (directPartsText) {
      return { kind: 'collection', text: directPartsText };
    }
  }

  // Recursive fallback for nested shapes (e.g. items[0].json._responseData)
  const nestedReply = findFirstInJson(data, (obj) => {
    if (typeof obj.reply === 'string' && obj.reply.trim()) {
      const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
      return { reply: obj.reply.trim(), status };
    }
    return null;
  });

  if (nestedReply) {
    if (nestedReply.status === 'chat') {
      return { kind: 'chat', text: nestedReply.reply };
    }
    const isDone =
      nestedReply.status === 'ready' ||
      nestedReply.status === 'done' ||
      nestedReply.status === 'completed';
    return { kind: isDone ? 'collection' : 'chat', text: nestedReply.reply };
  }

  const nestedPartsText = findFirstInJson(data, (obj) => {
    const text = extractPartsText(obj);
    return text || null;
  });

  if (nestedPartsText) {
    return { kind: 'collection', text: nestedPartsText };
  }

  return { kind: 'empty', text: '' };
}

function formatHttpErrorDetail(status: number, rawBody: string, statusText: string): string {
  const trimmed = (rawBody || '').trim();
  if (status === 404) {
    return 'HTTP 404: Data Collector webhook is not live. Publish/activate the workflow and retry.';
  }
  if (/<(?:!doctype|html|head|body|title|h1|h2|p|div)\b/i.test(trimmed)) {
    return `HTTP ${status}${statusText ? ` ${statusText}` : ''}: Server returned an error page.`;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const msg = parsed?.message || parsed?.error || parsed?.detail;
    if (typeof msg === 'string' && msg.trim()) {
      return `HTTP ${status}: ${msg.trim()}`;
    }
  } catch {
    // Plain text error body
  }
  const detail = trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
  return `HTTP ${status}: ${detail || statusText || 'Request failed'}`;
}

import type { CollectionRunContext } from '../types';

/**
 * Dynamically derives a concise request topic from the user message.
 * Safe fallback: never defaults an unrelated request to 'Procurement'.
 */
export function deriveTopicFromMessage(text: string): string {
  if (!text || !text.trim()) return '';
  const lower = text.toLowerCase().trim();

  // Insurance domain
  if (
    lower.includes('insurance') ||
    lower.includes('policy') ||
    lower.includes('policies') ||
    lower.includes('claim') ||
    lower.includes('claims') ||
    lower.includes('premium') ||
    lower.includes('premiums') ||
    lower.includes('underwriting') ||
    lower.includes('actuarial')
  ) {
    return 'Insurance';
  }

  // Procurement domain (only if explicitly procurement/supplier/PO related)
  if (
    lower.includes('procurement') ||
    lower.includes('purchase order') ||
    lower.includes('purchase orders') ||
    lower.includes('supplier') ||
    lower.includes('suppliers') ||
    lower.includes('vendor') ||
    lower.includes('vendors') ||
    lower.includes('rfq') ||
    lower.includes('requisition')
  ) {
    return 'Procurement';
  }

  // Supply Chain / Logistics
  if (
    lower.includes('supply chain') ||
    lower.includes('logistics') ||
    lower.includes('warehouse') ||
    lower.includes('shipment') ||
    lower.includes('inventory') ||
    lower.includes('freight')
  ) {
    return 'Supply Chain';
  }

  // Healthcare domain
  if (
    lower.includes('health') ||
    lower.includes('hospital') ||
    lower.includes('patient') ||
    lower.includes('clinical') ||
    lower.includes('medical') ||
    lower.includes('doctor')
  ) {
    return 'Healthcare';
  }

  // E-Commerce / Retail
  if (
    lower.includes('e-commerce') ||
    lower.includes('ecommerce') ||
    lower.includes('retail') ||
    lower.includes('shopping') ||
    lower.includes('cart') ||
    lower.includes('store')
  ) {
    return 'E-Commerce';
  }

  // Finance / Banking
  if (
    lower.includes('finance') ||
    lower.includes('financial') ||
    lower.includes('banking') ||
    lower.includes('accounting') ||
    lower.includes('ledger') ||
    lower.includes('revenue') ||
    lower.includes('payroll')
  ) {
    return 'Finance';
  }

  // Human Resources
  if (
    lower.includes('human resources') ||
    lower.includes('hr') ||
    lower.includes('employee') ||
    lower.includes('recruitment')
  ) {
    return 'Human Resources';
  }

  // Cybersecurity
  if (
    lower.includes('cybersecurity') ||
    lower.includes('security') ||
    lower.includes('vulnerability') ||
    lower.includes('malware') ||
    lower.includes('threat')
  ) {
    return 'Cybersecurity';
  }

  // Education
  if (
    lower.includes('education') ||
    lower.includes('student') ||
    lower.includes('school') ||
    lower.includes('university')
  ) {
    return 'Education';
  }

  // Clean domain extraction if no predefined keywords matched
  const cleaned = text
    .replace(/^find\s+(datasets?\s+(for|about|containing|with|on)\s+)?/i, '')
    .replace(/\bdatasets?\b/gi, '')
    .replace(/[.,;:!?]+$/, '')
    .trim();

  if (cleaned.length > 0) {
    const firstFewWords = cleaned.split(/\s+/).slice(0, 3).join(' ');
    return firstFewWords.charAt(0).toUpperCase() + firstFewWords.slice(1);
  }

  return '';
}

interface DataGenerationChatPageProps {
  onSelectRequirementForSchema?: (requirementText: string, runId?: string) => void;
  onNavigateToDatasets?: (context?: string | CollectionRunContext) => void;
  onNavigateToSchemaUpload?: () => void;
  onLatestMessageSubmitted?: (msg: { text: string; runId: string; timestamp: string }) => void;
}

const EXAMPLE_REQUESTS = [
  'Find procurement datasets containing purchase orders, suppliers, invoices, and payments.',
  'Find e-commerce datasets for customers, orders, products, and payments.',
  'Find finance datasets suitable for financial reporting and KPI analysis.',
];

interface ConvLoadingState {
  step: string;
  isCollecting: boolean;
  runId: string;
  requestText: string;
  startedAt: number;
}

export function DataGenerationChatPage({
  onSelectRequirementForSchema: _onSelectRequirementForSchema,
  onNavigateToDatasets,
  onNavigateToSchemaUpload: _onNavigateToSchemaUpload,
  onLatestMessageSubmitted,
}: DataGenerationChatPageProps) {
  const [conversations, setConversations] = useState<DataGenConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<DataGenMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [loadingByConv, setLoadingByConv] = useState<Record<string, ConvLoadingState>>({});
  const [errorByConv, setErrorByConv] = useState<Record<string, string | null>>({});
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [webhookMode, setWebhookMode] = useState<'production' | 'test'>('production');
  const [collectionDoneIds, setCollectionDoneIds] = useState<Set<string>>(() => readCollectionDoneIds());

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const historyByConvRef = useRef<Record<string, string>>({});
  const sendingConvIdsRef = useRef<Set<string>>(new Set());
  const activeConversationIdRef = useRef<string | null>(null);
  const deletedConvIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  const currentLoading = activeConversationId ? loadingByConv[activeConversationId] : undefined;
  const isLoading = Boolean(currentLoading);
  const isCollectingRun = Boolean(currentLoading?.isCollecting);
  const loadingStep = currentLoading?.step ?? '';
  const activeRunId = currentLoading?.runId ?? null;
  const activeRequestText = currentLoading?.requestText ?? '';
  const errorBanner = activeConversationId ? (errorByConv[activeConversationId] ?? null) : null;

  const webhookUrl = webhookMode === 'production' ? DATA_COLLECTOR_WEBHOOK_URL : DATA_COLLECTOR_WEBHOOK_TEST_URL;

  // Load conversations on mount
  useEffect(() => {
    loadConversations();
  }, []);

  const loadConversations = async () => {
    try {
      const convs = await fetchConversations();
      setConversations(convs);
      if (convs.length > 0 && !activeConversationIdRef.current) {
        activeConversationIdRef.current = convs[0].id;
        setActiveConversationId(convs[0].id);
      }
    } catch {
      // Ignored
    }
  };

  // Load messages and restore conversation history when active conversation changes
  useEffect(() => {
    if (!activeConversationId) {
      setMessages([]);
      return;
    }
    if (sendingConvIdsRef.current.has(activeConversationId)) {
      // If we just created/submitted on this conv, check whether we already have its messages or should fetch
      loadMessages(activeConversationId, true);
      return;
    }
    loadMessages(activeConversationId, false);
  }, [activeConversationId]);

  const loadMessages = async (convId: string, onlyIfEmpty: boolean) => {
    if (!onlyIfEmpty && activeConversationIdRef.current === convId) {
      setMessages([]);
    }
    try {
      const msgs = (await fetchMessages(convId))
        .filter((m) => m.conversation_id === convId)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

      if (activeConversationIdRef.current === convId) {
        setMessages((prev) => {
          if (onlyIfEmpty && prev.some((m) => m.conversation_id === convId)) {
            return prev;
          }
          return msgs;
        });
      }

      const rebuilt = buildHistoryFromMessages(msgs, convId);
      const saved = readStoredHistory(convId);
      const resolvedHistory = saved !== null ? sanitizeHistoryText(saved) : rebuilt;
      historyByConvRef.current[convId] = resolvedHistory;
      writeStoredHistory(convId, resolvedHistory);
    } catch {
      if (activeConversationIdRef.current === convId && !onlyIfEmpty) {
        setMessages([]);
      }
    }
  };

  // Auto-scroll
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, isLoading]);

  // Elapsed timer while current conversation is loading
  useEffect(() => {
    if (!currentLoading) {
      setElapsedSeconds(0);
      return;
    }
    const updateElapsed = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - currentLoading.startedAt) / 1000)));
    };
    updateElapsed();
    const interval = window.setInterval(updateElapsed, 1000);
    return () => clearInterval(interval);
  }, [currentLoading]);

  // Handle New Chat
  const handleNewChat = useCallback(async () => {
    const newId = `conv-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const newConv: DataGenConversation = {
      id: newId,
      title: 'New Dataset Request',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    historyByConvRef.current[newId] = '';
    writeStoredHistory(newId, '');
    await saveConversation(newConv);
    activeConversationIdRef.current = newId;
    setConversations((prev) => [newConv, ...prev]);
    setActiveConversationId(newId);
    setMessages([]);
    setInputText('');
  }, []);

  // Handle Delete Chat
  const handleDeleteChat = useCallback(
    async (id: string, e: React.MouseEvent) => {
      e.stopPropagation();
      deletedConvIdsRef.current.add(id);
      delete historyByConvRef.current[id];
      removeStoredHistory(id);
      setLoadingByConv((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setErrorByConv((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      await deleteConversation(id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeConversationIdRef.current === id) {
        const remaining = conversations.filter((c) => c.id !== id);
        if (remaining.length > 0) {
          activeConversationIdRef.current = remaining[0].id;
          setActiveConversationId(remaining[0].id);
        } else {
          activeConversationIdRef.current = null;
          setActiveConversationId(null);
          setMessages([]);
        }
      }
    },
    [conversations]
  );

  // Send message to Data Collector Webhook
  const handleSendMessage = useCallback(async () => {
    const trimmed = inputText.trim();
    if (!trimmed) return;

    let convId = activeConversationIdRef.current;
    if (convId && sendingConvIdsRef.current.has(convId)) return;

    const isFirstCreation = !convId;
    let existingMsgs = convId ? messages.filter((m) => m.conversation_id === convId) : [];

    let historyToSend = '';
    if (convId) {
      if (historyByConvRef.current[convId] !== undefined) {
        historyToSend = sanitizeHistoryText(historyByConvRef.current[convId]);
      } else {
        const stored = readStoredHistory(convId);
        if (stored !== null) {
          historyToSend = sanitizeHistoryText(stored);
        } else {
          if (existingMsgs.length === 0) {
            existingMsgs = (await fetchMessages(convId)).filter((m) => m.conversation_id === convId);
          }
          historyToSend = buildHistoryFromMessages(existingMsgs, convId);
        }
        historyByConvRef.current[convId] = historyToSend;
      }
    }

    const isConfirmingCollection = isConfirmationReply(trimmed, existingMsgs, historyToSend);

    // Create conversation if none exists
    if (!convId) {
      convId = `conv-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const title = trimmed.length > 40 ? trimmed.substring(0, 40) + '…' : trimmed;
      const newConv: DataGenConversation = {
        id: convId,
        title,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      historyToSend = '';
      historyByConvRef.current[convId] = '';
      writeStoredHistory(convId, '');
      sendingConvIdsRef.current.add(convId);
      activeConversationIdRef.current = convId;
      await saveConversation(newConv);
      setConversations((prev) => [newConv, ...prev]);
      setActiveConversationId(convId);
    } else {
      sendingConvIdsRef.current.add(convId);
      // Update title if first message
      const curr = conversations.find((c) => c.id === convId);
      if (curr && curr.title === 'New Dataset Request') {
        const title = trimmed.length > 40 ? trimmed.substring(0, 40) + '…' : trimmed;
        const updated = { ...curr, title, updated_at: new Date().toISOString() };
        await saveConversation(updated);
        setConversations((prev) => prev.map((c) => (c.id === convId ? updated : c)));
      }
    }

    const targetConvId = convId;
    setErrorByConv((prev) => ({ ...prev, [targetConvId]: null }));

    const requestId = `req-${Date.now()}`;
    const userMsg: DataGenMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      conversation_id: targetConvId,
      role: 'user',
      content: trimmed,
      request_id: requestId,
      created_at: new Date().toISOString(),
    };

    // Save and render user message in its own conversation
    await saveMessage(userMsg);
    onLatestMessageSubmitted?.({ text: trimmed, runId: requestId, timestamp: userMsg.created_at });
    if (activeConversationIdRef.current === targetConvId) {
      setMessages((prev) => (isFirstCreation ? [userMsg] : [...prev.filter((m) => m.conversation_id === targetConvId), userMsg]));
    }
    setInputText('');
    setLoadingByConv((prev) => ({
      ...prev,
      [targetConvId]: {
        step: isConfirmingCollection ? 'Collecting datasets...' : 'Typing...',
        isCollecting: isConfirmingCollection,
        runId: requestId,
        requestText: trimmed,
        startedAt: Date.now(),
      },
    }));

    const requestPayload = {
      message: trimmed,
      history: historyToSend,
    };

    const resolvedEndpoint = resolveWebhookUrl(webhookUrl) || webhookUrl;
    const endpointsToTry = [resolvedEndpoint, webhookUrl].filter((u, i, arr) => Boolean(u) && arr.indexOf(u) === i);

    // Collections can take several minutes; keep a generous timeout (>= 15 minutes)
    const requestTimeoutMs = Math.max(WEBHOOK_TIMEOUT_MS, 900000);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);

    let responseBody: unknown = null;
    let executedSuccessfully = false;
    let lastFailureDetail = '';

    try {
      for (const endpoint of endpointsToTry) {
        if (controller.signal.aborted) break;
        const bodyJson = JSON.stringify(requestPayload);
        console.log('[DataCollectorWebhook] Request:', {
          url: endpoint,
          targetUrl: webhookUrl,
          mode: webhookMode,
          body: requestPayload,
        });
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bodyJson,
            signal: controller.signal,
          });

          const rawText = await res.text();
          console.log('[DataCollectorWebhook] Response:', {
            url: endpoint,
            status: res.status,
            ok: res.ok,
            rawText,
          });
          if (res.ok) {
            if (!rawText.trim()) {
              lastFailureDetail = 'The workflow returned an empty response.';
              executedSuccessfully = false;
              break;
            }
            try {
              responseBody = JSON.parse(rawText);
            } catch {
              responseBody = rawText;
            }
            executedSuccessfully = true;
            break;
          }

          lastFailureDetail = formatHttpErrorDetail(res.status, rawText, res.statusText);
          // Do not fall back on HTTP error from an active proxy/endpoint
          break;
        } catch (networkErr: unknown) {
          console.error('[DataCollectorWebhook] Fetch error:', {
            url: endpoint,
            error: networkErr,
          });
          if (networkErr instanceof DOMException && networkErr.name === 'AbortError') {
            lastFailureDetail = `Request timed out after ${Math.round(requestTimeoutMs / 60000)} minutes.`;
            break;
          }
          const netMsg = networkErr instanceof Error ? networkErr.message : String(networkErr);
          lastFailureDetail = `Connection error: ${netMsg}`;
        }
      }
    } finally {
      clearTimeout(timeoutId);
    }

    try {
      if (deletedConvIdsRef.current.has(targetConvId)) return;

      if (executedSuccessfully) {
        const parsed = parseChatWebhookResponse(responseBody);

        if (parsed.kind === 'empty' || !parsed.text.trim()) {
          const emptyErr = 'The workflow returned an empty response.';
          setErrorByConv((prev) => ({ ...prev, [targetConvId]: emptyErr }));
          const errAgentMsg: DataGenMessage = {
            id: `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
            conversation_id: targetConvId,
            role: 'assistant',
            content: `${ERROR_PREFIX} ${emptyErr}`,
            request_id: requestId,
            created_at: new Date().toISOString(),
          };
          await saveMessage(errAgentMsg);
          if (activeConversationIdRef.current === targetConvId) {
            setMessages((prev) => [...prev.filter((m) => m.conversation_id === targetConvId), errAgentMsg]);
          }
        } else {
          const agentMsgId = `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
          const agentMsg: DataGenMessage = {
            id: agentMsgId,
            conversation_id: targetConvId,
            role: 'assistant',
            content: parsed.text,
            request_id: requestId,
            created_at: new Date().toISOString(),
          };

          if (parsed.kind === 'collection') {
            addCollectionDoneId(agentMsgId);
            setCollectionDoneIds((prev) => {
              const next = new Set(prev);
              next.add(agentMsgId);
              return next;
            });
          }

          await saveMessage(agentMsg);
          if (activeConversationIdRef.current === targetConvId) {
            setMessages((prev) => [...prev.filter((m) => m.conversation_id === targetConvId), agentMsg]);
          }

          const turnText = `User: ${sanitizeHistoryText(trimmed)}\nAgent: ${sanitizeHistoryText(parsed.text)}`;
          const nextHistory = historyToSend ? `${historyToSend}\n${turnText}` : turnText;
          historyByConvRef.current[targetConvId] = nextHistory;
          writeStoredHistory(targetConvId, nextHistory);
        }
      } else {
        const failureMsg = lastFailureDetail || 'Could not reach the workflow webhook.';
        setErrorByConv((prev) => ({ ...prev, [targetConvId]: failureMsg }));

        const errAgentMsg: DataGenMessage = {
          id: `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          conversation_id: targetConvId,
          role: 'assistant',
          content: `${ERROR_PREFIX} ${failureMsg}`,
          request_id: requestId,
          created_at: new Date().toISOString(),
        };
        await saveMessage(errAgentMsg);
        if (activeConversationIdRef.current === targetConvId) {
          setMessages((prev) => [...prev.filter((m) => m.conversation_id === targetConvId), errAgentMsg]);
        }
      }
    } catch (postProcessErr: unknown) {
      const errMsg = postProcessErr instanceof Error ? postProcessErr.message : String(postProcessErr);
      setErrorByConv((prev) => ({ ...prev, [targetConvId]: `Execution Error: ${errMsg}` }));
    } finally {
      sendingConvIdsRef.current.delete(targetConvId);
      setLoadingByConv((prev) => {
        if (!(targetConvId in prev)) return prev;
        const next = { ...prev };
        delete next[targetConvId];
        return next;
      });
    }
  }, [inputText, conversations, messages, webhookUrl, onLatestMessageSubmitted]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const currentConv = conversations.find((c) => c.id === activeConversationId);

  return (
    <PageContainer id="data-gen-chat-page" className="datagen-container">
      <PageHeader
        icon={<IconMessageSquare size={20} />}
        title="Data Generation Agent"
        subtitle="Describe your domain requirements. The agent will discover relevant open datasets from Kaggle, Hugging Face, GitHub & Zenodo and register them in Supabase."
        actions={
          <div className="webhook-mode-toggle">
            <button
              type="button"
              className={`webhook-mode-btn ${webhookMode === 'production' ? 'webhook-mode-btn--active' : ''}`}
              onClick={() => setWebhookMode('production')}
            >
              Production
            </button>
            <button
              type="button"
              className={`webhook-mode-btn ${webhookMode === 'test' ? 'webhook-mode-btn--active' : ''}`}
              onClick={() => setWebhookMode('test')}
            >
              Test
            </button>
          </div>
        }
      />

      <div className="datagen-page-layout">
        {/* ─── Left Conversations History Panel ─── */}
        <aside className="datagen-history-sidebar">
          <div className="datagen-history-header">
            <div className="datagen-history-title">
              <IconClock size={16} />
              <span>Chat History</span>
            </div>
            <button
              type="button"
              className="btn btn--primary btn--xs"
              onClick={handleNewChat}
              id="btn-new-chat"
            >
              + New Chat
            </button>
          </div>

          <div className="datagen-history-list">
            {conversations.length === 0 ? (
              <div className="datagen-history-empty">No conversations yet</div>
            ) : (
              conversations.map((c) => (
                <div
                  key={c.id}
                  className={`datagen-history-item ${c.id === activeConversationId ? 'datagen-history-item--active' : ''}`}
                  onClick={() => setActiveConversationId(c.id)}
                >
                  <div className="datagen-history-item__body">
                    <span className="datagen-history-item__title">{c.title}</span>
                    <span className="datagen-history-item__date">
                      {new Date(c.updated_at).toLocaleDateString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="datagen-history-delete-btn"
                    onClick={(e) => handleDeleteChat(c.id, e)}
                    title="Delete chat"
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* ─── Main Chat Interface ─── */}
        <section className="datagen-chat-main">

        {/* Error Banner */}
        {errorBanner && (
          <div className="info-banner info-banner--warning" style={{ margin: '12px 24px 0' }}>
            <IconWarning size={16} />
            <span>{errorBanner}</span>
          </div>
        )}

        {/* Messages Thread */}
        <div className="datagen-messages-thread">
          {messages.length === 0 ? (
            <div className="datagen-empty-chat">
              <div className="datagen-empty-icon">
                <IconSparkles size={32} />
              </div>
              <h3 className="datagen-empty-title">What datasets are you looking for?</h3>
              <p className="datagen-empty-desc">
                Click a sample request below or write your custom dataset criteria:
              </p>
              <div className="datagen-example-chips">
                {EXAMPLE_REQUESTS.map((req, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="datagen-example-chip"
                    onClick={() => {
                      setInputText(req);
                      textareaRef.current?.focus();
                    }}
                  >
                    &ldquo;{req}&rdquo;
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m) => {
              const isUser = m.role === 'user';
              return (
                <div
                  key={m.id}
                  className={`datagen-message-row ${isUser ? 'datagen-message-row--user' : 'datagen-message-row--agent'}`}
                >
                  <div className="datagen-message-card">
                    <div className="datagen-message-meta">
                      <span className={`datagen-role-badge ${isUser ? 'datagen-role--user' : 'datagen-role--agent'}`}>
                        {isUser ? 'Your Request' : 'Data Collector Agent'}
                      </span>
                      <span className="datagen-message-timestamp">
                        {new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>

                    <div className="datagen-message-content">
                      {renderFormattedMessage(m.content)}
                    </div>

                    {/* Show "View Datasets for this Run" ONLY after a finished collection */}
                    {!isUser && collectionDoneIds.has(m.id) && (
                      <div className="datagen-message-actions">
                        <button
                          type="button"
                          className="btn btn--secondary btn--xs"
                          onClick={() => {
                            const userMsg = messages.find(
                              (x) => x.request_id === m.request_id && x.role === 'user'
                            );
                            const dynamicTopic = deriveTopicFromMessage(userMsg?.content || '') || currentConv?.title || '';
                            onNavigateToDatasets?.({
                              runId: m.request_id || '',
                              topic: dynamicTopic,
                              requestText: userMsg?.content,
                              timestamp: m.created_at,
                            });
                          }}
                          title="Open Collected Datasets tab to view download links for this run"
                        >
                          <IconFolder size={12} />
                          View Datasets for this Run ➔
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {/* Loading indicator */}
          {isLoading && (
            <div className="datagen-message-row datagen-message-row--agent">
              <div className="datagen-message-card datagen-message-card--loading">
                <div className="datagen-spinner-row">
                  <span className="progress-message__spinner" />
                  <span className="datagen-loading-step">{loadingStep}</span>
                  {isCollectingRun && <span className="datagen-loading-timer">({elapsedSeconds}s)</span>}
                </div>
                {isCollectingRun && (
                  <>
                    <div className="datagen-loading-sub">
                      Running multi-source search on Hugging Face, Kaggle, GitHub &amp; Zenodo. This can take several minutes...
                    </div>
                    <div style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn btn--secondary btn--xs"
                        onClick={() => {
                          const dynamicTopic = deriveTopicFromMessage(activeRequestText) || currentConv?.title || '';
                          onNavigateToDatasets?.({
                            runId: activeRunId || '',
                            topic: dynamicTopic,
                            requestText: activeRequestText,
                            timestamp: new Date().toISOString(),
                          });
                        }}
                        title="Switch to Collected Datasets tab to watch records stream in live from Supabase"
                      >
                        <IconFolder size={12} />
                        Watch Datasets Live in Supabase ➔
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Input Area */}
        <div className="datagen-input-container">
          <div className="datagen-input-box">
            <textarea
              ref={textareaRef}
              className="datagen-textarea"
              rows={2}
              placeholder="E.g. Find procurement datasets with suppliers, purchase orders, invoices, and payments..."
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isLoading}
            />

            <div className="datagen-input-bar">
              <span className="datagen-input-hint">
                Press <kbd>Enter</kbd> to submit · <kbd>Shift + Enter</kbd> for newline
              </span>

              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={handleSendMessage}
                disabled={!inputText.trim() || isLoading}
                id="btn-send-data-gen"
              >
                {isLoading ? (
                  <>
                    <span className="progress-message__spinner" />
                    {isCollectingRun ? 'Collecting…' : 'Sending…'}
                  </>
                ) : (
                  <>
                    <IconSend size={14} />
                    Run Collector
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </section>
      </div>
    </PageContainer>
  );
}
