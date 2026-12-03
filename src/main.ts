import {
  createIcons,
  Settings,
  ArrowRight,
  CheckCircle,
  Share2,
  Check,
  Receipt,
  Trash2,
  PlusCircle,
  X,
  User,
  RefreshCw,
  Utensils,
  ShoppingBag,
  Zap,
  Coffee,
  Sparkles,
  MoreHorizontal,
  Users,
  Copy,
  CloudOff,
  Database,
  Delete,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Calendar,
  Filter,
  List,
  Calculator,
  Info,
  Pencil,
  History,
  Repeat,
  FileText,
  Download,
  Inbox,
  CalendarCheck,
  RotateCcw,
} from 'lucide';

import { CategoryType, Expense, Household, RecurringTemplate, SettlementLog, SplitType, SyncQueueItem } from './types.ts';
import { LocalStorageService } from './services/storage.ts';
import { SupabaseService } from './services/supabaseService.ts';
import { getSupabaseConfig, saveSupabaseConfig, clearSupabaseConfig } from './supabase.ts';
import {
  calculateSettlement,
  generateLineSettlementText,
  getCurrentYearMonth,
  formatYearMonth,
  shiftMonth,
  filterExpensesByMonth,
  getAvailableMonths,
} from './logic/settlement.ts';
import { renderHeader } from './components/Header.ts';
import { renderMonthNavigator } from './components/MonthNavigator.ts';
import { renderSettlementCard } from './components/SettlementCard.ts';
import { renderCategoryBar } from './components/CategoryBar.ts';
import { renderExpenseList } from './components/ExpenseList.ts';
import { renderExpenseModal } from './components/ExpenseModal.ts';
import { renderSettingsModal } from './components/SettingsModal.ts';
import { renderSettlementHistoryModal } from './components/SettlementHistoryModal.ts';
import { renderRecurringModal } from './components/RecurringModal.ts';
import { downloadExpensesCsv } from './utils/csv.ts';
import { SyncQueueService } from './services/syncQueue.ts';
import { getQuickPresets, getAllTags, parseTagsInput } from './logic/preset.ts';

// アプリケーション状態
let household: Household = LocalStorageService.getHousehold();
let expenses: Expense[] = LocalStorageService.getExpenses();
let settlementLogs: SettlementLog[] = LocalStorageService.getSettlementLogs();
let recurringTemplates: RecurringTemplate[] = LocalStorageService.getRecurringTemplates();
let selectedYearMonth: string = getCurrentYearMonth();
let showAllExpenses = true;
let selectedTag: string | null = null;
let isCloudSyncActive = false;
let needsCloudReconnect = false;
let reconnectPromise: Promise<boolean> | null = null;
let cloudSyncGen = 0;
let loadSeq = 0;
let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

// 再送で作成した支出の「端末内の id → サーバーの id」。画面に端末内の id が残っている間に使う
const sentIds = new Map<string, string>();
// 直接送信中の支出 id。同じ支出の古い未送信分を並行して送らない
const directWrites = new Set<string>();

// 支出の編集・削除を直接送る。失敗したら false
async function sendExpenseWrite(id: string, send: () => Promise<boolean>): Promise<boolean> {
  directWrites.add(id);
  try {
    if (SyncQueueService.hasPendingWrite(id)) await SyncQueueService.whenIdle();
    const superseded = SyncQueueService.pendingUpdateIds(id);
    const ok = await send();
    if (ok) superseded.forEach((itemId) => SyncQueueService.dequeue(itemId));
    return ok;
  } catch (e) {
    console.warn('Online write failed', e);
    return false;
  } finally {
    directWrites.delete(id);
  }
}

// 直接送信中の月 (`世帯|年月`)。同じ月の古い未送信の精算・取消を並行して送らない
const directMonthWrites = new Set<string>();
// 月ごとの操作の通し番号。後の操作があれば、古い操作の失敗をキューに積まない
const monthOpSeq = new Map<string, number>();
// 直接送信中の固定費削除 id。同じ固定費の未送信削除を並行して送らない
const directRecurringDeletes = new Set<string>();
// 直接送信中の精算ログ操作 (`世帯|年月`)。同じ月の未送信ログ操作を並行して送らない
const directMonthLogWrites = new Set<string>();
// 月ごとの精算ログ操作の通し番号。後のログ操作 (精算・取消・個別削除) があれば古い失敗を積まない
const monthLogOpSeq = new Map<string, number>();

// 固定費の削除を直接送る。成功したら同じ id の未送信削除を外す
async function sendRecurringDelete(id: string): Promise<boolean> {
  directRecurringDeletes.add(id);
  try {
    if (SyncQueueService.pendingRecurringDeleteIds(id).length > 0) await SyncQueueService.whenIdle();
    const superseded = SyncQueueService.pendingRecurringDeleteIds(id);
    const ok = await SupabaseService.deleteRecurringTemplate(id);
    if (ok) superseded.forEach((itemId) => SyncQueueService.dequeue(itemId));
    return ok;
  } catch (e) {
    console.warn('Online recurring delete failed', e);
    return false;
  } finally {
    directRecurringDeletes.delete(id);
  }
}

// 精算履歴の月単位削除を直接送る。成功時は精算ログ系の未送信操作のみ外す (settle_month 等は残す)
async function sendMonthLogDelete(householdId: string, yearMonth: string): Promise<boolean> {
  const key = `${householdId}|${yearMonth}`;
  directMonthLogWrites.add(key);
  try {
    if (SyncQueueService.monthLogOpIds(householdId, yearMonth).length > 0) await SyncQueueService.whenIdle();
    const superseded = SyncQueueService.monthLogOpIds(householdId, yearMonth);
    const ok = await SupabaseService.deleteSettlementLogByMonth(householdId, yearMonth);
    if (ok) superseded.forEach((itemId) => SyncQueueService.dequeue(itemId));
    return ok;
  } catch (e) {
    console.warn('Online settlement log delete failed', e);
    return false;
  } finally {
    directMonthLogWrites.delete(key);
  }
}

function excludePendingDeletedLogs(logs: SettlementLog[], householdId: string): SettlementLog[] {
  const deletedMonths = SyncQueueService.pendingDeletedLogMonths(householdId);
  if (deletedMonths.size === 0) return logs;
  return logs.filter((l) => !deletedMonths.has(l.year_month));
}

function excludePendingDeletedRecurring(templates: RecurringTemplate[]): RecurringTemplate[] {
  const deletedIds = SyncQueueService.pendingRecurringDeleteIdSet();
  if (deletedIds.size === 0) return templates;
  return templates.filter((t) => !deletedIds.has(t.id));
}

const isLocalOnlyRecurringId = (id: string): boolean =>
  id.startsWith('rec-') || id.startsWith('local-') || id.startsWith('sample-');

const isLocalOnlyHouseholdId = (householdId: string): boolean =>
  !householdId || householdId.startsWith('local-');

// 精算・取消を直接送る。同じ月の未送信は、直接の送信が成功するまでキューに残す (途中で再読み込みしても失わない)。
// 送信中の再送があれば、終わるのを待ってから送る (後から届いて巻き戻さないように)
async function sendMonthWrite(householdId: string, yearMonth: string, send: () => Promise<boolean>): Promise<boolean> {
  const key = `${householdId}|${yearMonth}`;
  directMonthWrites.add(key);
  try {
    // 同じ月の未送信の編集も待つ (送信中の古い is_settled が、精算のあとに届かないように)
    if (
      SyncQueueService.monthOpIds(householdId, yearMonth).length > 0 ||
      SyncQueueService.pendingMonthUpdateIds(householdId, yearMonth).length > 0
    ) {
      await SyncQueueService.whenIdle();
    }
    const superseded = SyncQueueService.monthOpIds(householdId, yearMonth);
    const ok = await send();
    if (ok) superseded.forEach((itemId) => SyncQueueService.dequeue(itemId));
    return ok;
  } finally {
    directMonthWrites.delete(key);
  }
}

// 追加を再送キューに積み、端末にも保存する
function queueNewExpense(payload: Omit<Expense, 'id' | 'created_at'>) {
  const item = SyncQueueService.enqueue('create_expense', payload);
  SyncQueueService.setLocalId(item.id, LocalStorageService.addExpense(payload).id);
}

// トースト通知を表示する関数
function showToast(message: string, type: 'success' | 'info' | 'error' = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  const bgClass =
    type === 'success'
      ? 'bg-[#2d312e] text-[#fbfaf8] border-[#454c47]'
      : type === 'error'
      ? 'bg-[#c26d7f] text-white border-[#d48393]'
      : 'bg-[#52796f] text-white border-[#679185]';

  toast.className = `${bgClass} px-4 py-3 rounded-2xl text-xs font-bold shadow-card border flex items-center gap-2 animate-slide-up pointer-events-auto transition-all`;
  const span = document.createElement('span');
  span.textContent = message;
  toast.appendChild(span);

  container.appendChild(toast);


  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => toast.remove(), 250);
  }, 2500);
}

// ローカル状態へ戻す（クラウド同期・Realtime購読を解除し、端末保存データを読み直す）
function resetToLocalState() {
  cloudSyncGen++;
  SupabaseService.unsubscribe();
  isCloudSyncActive = false;
  household = LocalStorageService.getHousehold();
  expenses = LocalStorageService.getExpenses();
  settlementLogs = LocalStorageService.getSettlementLogs();
  recurringTemplates = LocalStorageService.getRecurringTemplates();
}

// データのロード（クラウドまたはローカル）
async function loadData(): Promise<{ success: boolean; errorMsg?: string; stale?: boolean }> {
  const seq = ++loadSeq;
  const isStale = () => seq !== loadSeq;
  const config = getSupabaseConfig();
  if (config) {
    try {
      const { userId, errorMsg } = await SupabaseService.ensureAuth();
      if (isStale()) return { success: false, stale: true };
      if (!userId) {
        resetToLocalState();
        return { success: false, errorMsg: errorMsg || '認証に失敗しました' };
      }

      const householdResult = await SupabaseService.getHouseholdStatus();
      if (isStale()) return { success: false, stale: true };
      if (householdResult.status === 'error') {
        resetToLocalState();
        return { success: false, errorMsg: '世帯情報の取得に失敗しました。再読み込みして再試行してください' };
      }

      let cloudHousehold: Household | null = null;
      if (householdResult.status === 'found') {
        cloudHousehold = householdResult.household;
      } else {
        if (isStale()) return { success: false, stale: true };
        cloudHousehold = await SupabaseService.createHousehold(
          household.name,
          household.user1_name,
          household.user2_name
        );
        if (isStale()) return { success: false, stale: true };
      }

      if (cloudHousehold) {
        const cloudExpenses = await SupabaseService.getExpenses();
        if (isStale()) return { success: false, stale: true };

        // 精算ログ & 固定費テンプレートのロード (取得失敗時はローカルへフォールバック、成功時は0件でもクラウドを正とする)
        const cloudLogs = await SupabaseService.fetchSettlementLogs();
        if (isStale()) return { success: false, stale: true };

        const cloudRecurring = await SupabaseService.fetchRecurringTemplates();
        if (isStale()) return { success: false, stale: true };

        const nextLogs =
          cloudLogs !== null
            ? excludePendingDeletedLogs(cloudLogs, cloudHousehold.id)
            : LocalStorageService.getSettlementLogs();
        const nextRecurring =
          cloudRecurring !== null
            ? excludePendingDeletedRecurring(cloudRecurring)
            : LocalStorageService.getRecurringTemplates();

        household = cloudHousehold;
        expenses = cloudExpenses;
        settlementLogs = nextLogs;
        recurringTemplates = nextRecurring;
        isCloudSyncActive = true;
        needsCloudReconnect = false;
        const syncGen = ++cloudSyncGen;

        // リアルタイム変更購読の開始
        SupabaseService.subscribeToChanges(async () => {
          if (!isCloudSyncActive || syncGen !== cloudSyncGen) return;
          const updatedHousehold = await SupabaseService.getHousehold();
          if (!isCloudSyncActive || syncGen !== cloudSyncGen) return;
          const updatedExpenses = await SupabaseService.getExpenses();
          if (!isCloudSyncActive || syncGen !== cloudSyncGen) return;
          const updatedLogs = await SupabaseService.fetchSettlementLogs();
          if (!isCloudSyncActive || syncGen !== cloudSyncGen) return;
          if (updatedHousehold) household = updatedHousehold;
          expenses = updatedExpenses;
          if (updatedLogs !== null) settlementLogs = excludePendingDeletedLogs(updatedLogs, household.id);
          renderApp();
        });
        return { success: true };
      } else {
        resetToLocalState();
        return { success: false, errorMsg: 'テーブルが見つかりません。SQL Editorで schema.sql を実行してください。' };
      }
    } catch (e: any) {
      if (isStale()) return { success: false, stale: true };
      resetToLocalState();
      console.warn('Cloud sync load failed, falling back to local', e);
      return { success: false, errorMsg: e?.message || '接続エラーが発生しました' };
    }
  }

  // フォールバック: ローカルストレージ
  resetToLocalState();
  return { success: true };
}

// 画面全体の描画
function renderApp() {
  const app = document.getElementById('app');
  if (!app) return;

  const currentYM = getCurrentYearMonth();
  const selectedMonthLabel = formatYearMonth(selectedYearMonth);
  const availableMonths = getAvailableMonths(expenses, currentYM, selectedYearMonth);

  // 選択月の支出データ
  const monthlyExpenses = filterExpensesByMonth(expenses, selectedYearMonth);

  // 選択中のタグが現在の月内に存在しない場合は自動クリア (幽霊フィルター防止)
  if (selectedTag) {
    const hasTagInMonth = monthlyExpenses.some((e) => e.tags && e.tags.includes(selectedTag!));
    if (!hasTagInMonth) {
      selectedTag = null;
    }
  }

  const unsettledInMonth = monthlyExpenses.filter((e) => !e.is_settled);
  const monthlyTotal = monthlyExpenses.reduce((sum, e) => sum + e.amount, 0);

  // その月の立替総額（精算完了後も0にならず実績を表示）
  const user1TotalPaid = monthlyExpenses
    .filter((e) => e.paid_by_name === household.user1_name)
    .reduce((sum, e) => sum + e.amount, 0);
  const user2TotalPaid = monthlyExpenses
    .filter((e) => e.paid_by_name === household.user2_name)
    .reduce((sum, e) => sum + e.amount, 0);

  // よく使うクイックプリセット (過去の支出実績から抽出)
  const quickPresets = getQuickPresets(expenses, household);
  const availableTags = getAllTags(expenses);

  // 選択月に対する精算計算
  const settlementSummary = calculateSettlement(unsettledInMonth, household);
  const supabaseConfig = getSupabaseConfig();

  app.innerHTML = `
    <!-- 独立した上部ヘッダー (画面最上部に固定) -->
    ${renderHeader(isCloudSyncActive, SyncQueueService.getPendingCount(), isOnline)}

    <!-- 独立した月切り替えタブ (上部ヘッダーの下に最前面で固定され、横幅固定・横いっぱいに表示) -->
    <div class="sticky top-14 z-20 bg-[#fbfaf8] py-2 px-4 w-full max-w-md mx-auto box-border">
      ${renderMonthNavigator(selectedYearMonth, currentYM, availableMonths)}
    </div>

    <main class="w-full max-w-md mx-auto px-4 pb-24 space-y-3.5 flex-1 box-border">

      ${renderSettlementCard(
        settlementSummary,
        household,
        selectedMonthLabel,
        unsettledInMonth.length,
        monthlyTotal,
        user1TotalPaid,
        user2TotalPaid
      )}
      ${renderCategoryBar(monthlyExpenses, selectedMonthLabel)}
      ${renderExpenseList(monthlyExpenses, household, showAllExpenses, selectedMonthLabel, selectedTag)}
    </main>
    ${renderExpenseModal(household, quickPresets, availableTags)}
    ${renderSettingsModal(household, supabaseConfig, isCloudSyncActive, selectedYearMonth)}
    ${renderSettlementHistoryModal(settlementLogs, household, expenses)}
    ${renderRecurringModal(recurringTemplates, household, selectedYearMonth)}
  `;

  // プルダウンの値を確実に選択中の月に設定（ブラウザキャッシュ対策）
  const selectMonthDropdown = document.getElementById('select-month-dropdown') as HTMLSelectElement;
  if (selectMonthDropdown) {
    selectMonthDropdown.value = selectedYearMonth;
  }


  // Lucideアイコンの再描画
  createIcons({
    icons: {
      Settings,
      ArrowRight,
      CheckCircle,
      Share2,
      Check,
      Receipt,
      Trash2,
      PlusCircle,
      X,
      User,
      RefreshCw,
      Utensils,
      ShoppingBag,
      Zap,
      Coffee,
      Sparkles,
      MoreHorizontal,
      Users,
      Copy,
      CloudOff,
      Database,
      Delete,
      ChevronLeft,
      ChevronRight,
      ChevronDown,
      Calendar,
      Filter,
      List,
      Calculator,
      Info,
      Pencil,
      History,
      Repeat,
      FileText,
      Download,
      Inbox,
      CalendarCheck,
      RotateCcw,
    },
  });


  // イベントリスナーの再紐付け
  attachEventListeners(settlementSummary, selectedMonthLabel, unsettledInMonth.length);
}

// イベントリスナーの登録
function attachEventListeners(
  settlementSummary: ReturnType<typeof calculateSettlement>,
  selectedMonthLabel: string,
  unsettledCountInMonth: number
) {
  // 1. 月ナビゲーターのイベント
  const btnPrevMonth = document.getElementById('btn-prev-month');
  const btnNextMonth = document.getElementById('btn-next-month');
  const btnCurrentMonth = document.getElementById('btn-current-month');
  const selectMonthDropdown = document.getElementById('select-month-dropdown') as HTMLSelectElement;

  btnPrevMonth?.addEventListener('click', () => {
    selectedYearMonth = shiftMonth(selectedYearMonth, -1);
    selectedTag = null;
    renderApp();
  });

  btnNextMonth?.addEventListener('click', () => {
    selectedYearMonth = shiftMonth(selectedYearMonth, 1);
    selectedTag = null;
    renderApp();
  });

  btnCurrentMonth?.addEventListener('click', () => {
    selectedYearMonth = getCurrentYearMonth();
    selectedTag = null;
    renderApp();
  });

  selectMonthDropdown?.addEventListener('change', (e) => {
    const target = e.target as HTMLSelectElement;
    if (target.value) {
      selectedYearMonth = target.value;
      selectedTag = null;
      renderApp();
    }
  });

  // 2. 支出モーダル開閉 & テンキー状態管理
  const btnOpenModal = document.getElementById('btn-open-modal');
  const btnCloseModal = document.getElementById('btn-close-modal');
  const modalOverlay = document.getElementById('expense-modal-overlay');

  const displayAmount = document.getElementById('display-amount');
  const inputAmount = document.getElementById('input-amount') as HTMLInputElement;

  let currentAmountStr = '0';

  const updateAmountDisplay = () => {
    const val = parseInt(currentAmountStr, 10) || 0;
    if (displayAmount) {
      displayAmount.textContent = val.toLocaleString();
    }
    if (inputAmount) {
      inputAmount.value = val.toString();
    }
  };

  const openModal = (expenseId?: string) => {
    const inputExpenseId = document.getElementById('input-expense-id') as HTMLInputElement;
    const modalTitle = document.getElementById('modal-expense-title');
    const btnHeaderSaveText = document.getElementById('btn-header-save-text');
    const titleInput = document.getElementById('input-title') as HTMLInputElement;
    const dateInput = document.getElementById('input-date') as HTMLInputElement;
    const tagsInput = document.getElementById('input-tags') as HTMLInputElement;
    const inputPayer = document.getElementById('input-payer') as HTMLInputElement;
    const inputCategory = document.getElementById('input-category') as HTMLInputElement;
    const inputSplitType = document.getElementById('input-split-type') as HTMLInputElement;
    const labelSelectedSplit = document.getElementById('label-selected-split');
    const splitButtons = document.querySelectorAll<HTMLButtonElement>('.split-btn');

    const updateSplitUI = (split: SplitType) => {
      if (inputSplitType) inputSplitType.value = split;
      if (labelSelectedSplit) {
        if (split === 'equal') labelSelectedSplit.textContent = '等分 (50:50)';
        else if (split === 'user1_full') labelSelectedSplit.textContent = `${household.user1_name}が全額`;
        else if (split === 'user2_full') labelSelectedSplit.textContent = `${household.user2_name}が全額`;
        else labelSelectedSplit.textContent = `基本比率 (${household.ratio_user1}:${household.ratio_user2})`;
      }
      splitButtons.forEach((b) => {
        const match = b.dataset.split === split;
        if (match) {
          b.className =
            'split-btn py-1.5 px-0.5 rounded-lg text-[10px] font-extrabold transition-all bg-white text-[#426b42] shadow-2xs flex flex-col items-center justify-center cursor-pointer';
        } else {
          b.className =
            'split-btn py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-[#8a857b] hover:text-[#2d312e] flex flex-col items-center justify-center cursor-pointer min-w-0';
        }
      });
    };

    if (expenseId) {
      // 編集モード
      const exp = expenses.find((e) => e.id === expenseId);
      if (!exp) return;

      if (inputExpenseId) inputExpenseId.value = exp.id;
      if (modalTitle) modalTitle.textContent = '支出を編集する';
      if (btnHeaderSaveText) btnHeaderSaveText.textContent = '保存';

      currentAmountStr = exp.amount.toString();
      updateAmountDisplay();

      if (titleInput) titleInput.value = exp.title || '';
      if (dateInput) dateInput.value = exp.expense_date;
      if (tagsInput) {
        tagsInput.value = exp.tags && exp.tags.length > 0 ? exp.tags.join(', ') : '';
      }

      updateSplitUI(exp.split_type || 'ratio');

      if (inputPayer) {
        inputPayer.value = exp.paid_by_name;
        payerButtons.forEach((b) => {
          const isUser1 = exp.paid_by_name === household.user1_name;
          const match = b.dataset.payer === exp.paid_by_name;
          if (match) {
            b.className = `payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all bg-white ${
              isUser1 ? 'text-[#3d637d]' : 'text-[#9c4c5e]'
            } shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer truncate`;
          } else {
            b.className =
              'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all text-[#8a857b] hover:text-[#2d312e] flex items-center justify-center gap-1.5 cursor-pointer truncate';
          }
        });
      }

      if (inputCategory) {
        inputCategory.value = exp.category;
        catButtons.forEach((b) => {
          if (b.dataset.category === exp.category) {
            b.classList.add('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
            b.classList.remove('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
          } else {
            b.classList.remove('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
            b.classList.add('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
          }
        });
      }
    } else {
      // 新規登録モード
      if (inputExpenseId) inputExpenseId.value = '';
      if (modalTitle) modalTitle.textContent = '支出を記録する';
      if (btnHeaderSaveText) btnHeaderSaveText.textContent = '保存';

      currentAmountStr = '0';
      updateAmountDisplay();
      if (titleInput) titleInput.value = '';
      if (tagsInput) tagsInput.value = '';

      updateSplitUI('ratio');

      if (dateInput) {
        const today = new Date().toISOString().split('T')[0];
        if (today.startsWith(selectedYearMonth)) {
          dateInput.value = today;
        } else {
          dateInput.value = `${selectedYearMonth}-01`;
        }
      }

      if (inputPayer) {
        inputPayer.value = household.user1_name;
        payerButtons.forEach((b, idx) => {
          if (idx === 0) {
            b.className =
              'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all bg-white text-[#3d637d] shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer truncate';
          } else {
            b.className =
              'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all text-[#8a857b] hover:text-[#2d312e] flex items-center justify-center gap-1.5 cursor-pointer truncate';
          }
        });
      }

      if (inputCategory) {
        inputCategory.value = 'food';
        catButtons.forEach((b, idx) => {
          if (idx === 0) {
            b.classList.add('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
            b.classList.remove('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
          } else {
            b.classList.remove('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-xs', 'ring-1', 'ring-[#52796f]/30');
            b.classList.add('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
          }
        });
      }
    }

    modalOverlay?.classList.remove('hidden');
  };

  const closeModal = () => {
    modalOverlay?.classList.add('hidden');
  };

  btnOpenModal?.addEventListener('click', () => openModal());
  btnCloseModal?.addEventListener('click', closeModal);
  modalOverlay?.addEventListener('click', (e) => {
    if (e.target === modalOverlay) closeModal();
  });

  // クイックプリセット反映処理（金額は設定せず、メモ・カテゴリ・支払者・負担方法のみ反映）
  const applyPresetData = (data: {
    title: string;
    category: CategoryType;
    payer: string;
    split: SplitType;
  }) => {
    const titleInput = document.getElementById('input-title') as HTMLInputElement;
    const inputCategory = document.getElementById('input-category') as HTMLInputElement;
    const inputPayer = document.getElementById('input-payer') as HTMLInputElement;
    const inputSplitType = document.getElementById('input-split-type') as HTMLInputElement;
    const labelSelectedSplit = document.getElementById('label-selected-split');
    const splitButtons = document.querySelectorAll<HTMLButtonElement>('.split-btn');

    if (titleInput) titleInput.value = data.title;

    if (inputCategory) {
      inputCategory.value = data.category;
      catButtons.forEach((b) => {
        if (b.dataset.category === data.category) {
          b.classList.add('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
          b.classList.remove('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
        } else {
          b.classList.remove('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
          b.classList.add('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
        }
      });
    }

    if (inputPayer) {
      inputPayer.value = data.payer;
      payerButtons.forEach((b) => {
        const isUser1 = data.payer === household.user1_name;
        const match = b.dataset.payer === data.payer;
        if (match) {
          b.className = `payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all bg-white ${
            isUser1 ? 'text-[#3d637d]' : 'text-[#9c4c5e]'
          } shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer truncate`;
        } else {
          b.className =
            'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all text-[#8a857b] hover:text-[#2d312e] flex items-center justify-center gap-1.5 cursor-pointer truncate';
        }
      });
    }

    if (inputSplitType) inputSplitType.value = data.split;
    if (labelSelectedSplit) {
      if (data.split === 'equal') labelSelectedSplit.textContent = '等分 (50:50)';
      else if (data.split === 'user1_full') labelSelectedSplit.textContent = `${household.user1_name}が全額`;
      else if (data.split === 'user2_full') labelSelectedSplit.textContent = `${household.user2_name}が全額`;
      else labelSelectedSplit.textContent = `基本比率 (${household.ratio_user1}:${household.ratio_user2})`;
    }
    splitButtons.forEach((b) => {
      const match = b.dataset.split === data.split;
      if (match) {
        b.className =
          'split-btn py-1.5 px-0.5 rounded-lg text-[10px] font-extrabold transition-all bg-white text-[#426b42] shadow-2xs flex flex-col items-center justify-center cursor-pointer';
      } else {
        b.className =
          'split-btn py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-[#8a857b] hover:text-[#2d312e] flex flex-col items-center justify-center cursor-pointer min-w-0';
      }
    });
  };

  // メイン画面のクイックプリセットボタン (タップで即モーダル展開＆反映)
  document.querySelectorAll<HTMLButtonElement>('[data-preset-trigger]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const title = btn.dataset.title || '';
      const category = (btn.dataset.category || 'food') as CategoryType;
      const payer = btn.dataset.payer || household.user1_name;
      const split = (btn.dataset.split || 'ratio') as SplitType;
      openModal();
      applyPresetData({ title, category, payer, split });
    });
  });

  // モーダル内のクイックプリセット補完ボタン
  document.querySelectorAll<HTMLButtonElement>('[data-preset-fill]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const title = btn.dataset.title || '';
      const category = (btn.dataset.category || 'food') as CategoryType;
      const payer = btn.dataset.payer || household.user1_name;
      const split = (btn.dataset.split || 'ratio') as SplitType;
      applyPresetData({ title, category, payer, split });
    });
  });

  // タグ候補チップス (タップで #input-tags に追加・トグル)
  document.querySelectorAll<HTMLButtonElement>('.tag-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tag = btn.dataset.tagChip;
      if (!tag) return;
      const tagsInput = document.getElementById('input-tags') as HTMLInputElement;
      if (!tagsInput) return;

      const currentTags = parseTagsInput(tagsInput.value);
      const idx = currentTags.indexOf(tag);
      if (idx >= 0) {
        currentTags.splice(idx, 1);
      } else {
        currentTags.push(tag);
      }
      tagsInput.value = currentTags.join(', ');
    });
  });

  // 支出一覧のタグフィルター切り替え
  document.querySelectorAll<HTMLButtonElement>('[data-filter-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tag = btn.dataset.filterTag || null;
      selectedTag = tag;
      renderApp();
    });
  });


  // テンキー数字入力
  const numButtons = document.querySelectorAll<HTMLButtonElement>('.keypad-num-btn');
  numButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const num = btn.dataset.num;
      if (!num) return;

      if (currentAmountStr === '0') {
        if (num === '00' || num === '0') return;
        currentAmountStr = num;
      } else {
        if (currentAmountStr.length >= 8) return; // 上限 99,999,999
        currentAmountStr += num;
      }
      updateAmountDisplay();
    });
  });

  // テンキー 1文字消去 (Backspace)
  const btnBackspace = document.getElementById('btn-keypad-backspace');
  btnBackspace?.addEventListener('click', () => {
    if (currentAmountStr.length > 1) {
      currentAmountStr = currentAmountStr.slice(0, -1);
    } else {
      currentAmountStr = '0';
    }
    updateAmountDisplay();
  });

  // テンキークリア (Clear)
  const btnClear = document.getElementById('btn-keypad-clear');
  btnClear?.addEventListener('click', () => {
    currentAmountStr = '0';
    updateAmountDisplay();
  });

  // クイック加算 (+1,000, +5,000, +10,000)
  const quickAddButtons = document.querySelectorAll<HTMLButtonElement>('.quick-add-btn');
  quickAddButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const addVal = parseInt(btn.dataset.add || '0', 10);
      const cur = parseInt(currentAmountStr, 10) || 0;
      const next = Math.min(cur + addVal, 99999999);
      currentAmountStr = next.toString();
      updateAmountDisplay();
    });
  });

  // 3. 支払者トグル (夫 / 妻)
  const payerButtons = document.querySelectorAll<HTMLButtonElement>('.payer-btn');
  const inputPayer = document.getElementById('input-payer') as HTMLInputElement;

  payerButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const payer = btn.dataset.payer;
      if (!payer || !inputPayer) return;

      inputPayer.value = payer;
      const isUser1 = payer === household.user1_name;

      payerButtons.forEach((b) => {
        b.className =
          'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all text-[#8a857b] hover:text-[#2d312e] flex items-center justify-center gap-1.5 cursor-pointer truncate';
      });

      if (isUser1) {
        btn.className =
          'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all bg-white text-[#3d637d] shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer truncate';
      } else {
        btn.className =
          'payer-btn py-1.5 rounded-lg text-xs font-extrabold transition-all bg-white text-[#9c4c5e] shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer truncate';
      }
    });
  });

  // 4. カテゴリ選択
  const catButtons = document.querySelectorAll<HTMLButtonElement>('.category-btn');
  const inputCategory = document.getElementById('input-category') as HTMLInputElement;

  catButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const cat = btn.dataset.category as CategoryType;
      if (!cat || !inputCategory) return;

      inputCategory.value = cat;
      catButtons.forEach((b) => {
        b.classList.remove('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
        b.classList.add('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
      });
      btn.classList.add('border-[#52796f]', 'bg-[#edf4ee]', 'text-[#426b42]', 'font-black', 'shadow-2xs', 'ring-1', 'ring-[#52796f]/30');
      btn.classList.remove('border-[#eeebe4]', 'bg-[#fbfaf8]', 'text-[#6d746f]');
    });
  });

  // 4-2. 負担方法選択 (split_type)
  const splitButtons = document.querySelectorAll<HTMLButtonElement>('.split-btn');
  const inputSplitType = document.getElementById('input-split-type') as HTMLInputElement;
  const labelSelectedSplit = document.getElementById('label-selected-split');

  splitButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const split = (btn.dataset.split as SplitType) || 'ratio';
      if (inputSplitType) inputSplitType.value = split;
      if (labelSelectedSplit) {
        if (split === 'equal') labelSelectedSplit.textContent = '等分 (50:50)';
        else if (split === 'user1_full') labelSelectedSplit.textContent = `${household.user1_name}が全額`;
        else if (split === 'user2_full') labelSelectedSplit.textContent = `${household.user2_name}が全額`;
        else labelSelectedSplit.textContent = `基本比率 (${household.ratio_user1}:${household.ratio_user2})`;
      }
      splitButtons.forEach((b) => {
        const match = b.dataset.split === split;
        if (match) {
          b.className =
            'split-btn py-1.5 px-0.5 rounded-lg text-[10px] font-extrabold transition-all bg-white text-[#426b42] shadow-2xs flex flex-col items-center justify-center cursor-pointer';
        } else {
          b.className =
            'split-btn py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-[#8a857b] hover:text-[#2d312e] flex flex-col items-center justify-center cursor-pointer min-w-0';
        }
      });
    });
  });

  // 5. 支出フォーム送信
  const formExpense = document.getElementById('form-expense') as HTMLFormElement;
  const btnSubmitExpense = document.getElementById('btn-submit-expense') as HTMLButtonElement | null;
  const btnHeaderSave = document.getElementById('btn-header-save-expense') as HTMLButtonElement | null;
  let isSubmitting = false;

  btnHeaderSave?.addEventListener('click', () => {
    formExpense?.requestSubmit();
  });

  formExpense?.addEventListener('submit', async (e) => {
    e.preventDefault();

    if (isSubmitting) return;

    const amountInput = document.getElementById('input-amount') as HTMLInputElement;
    const payerInput = document.getElementById('input-payer') as HTMLInputElement;
    const catInput = document.getElementById('input-category') as HTMLInputElement;
    const titleInput = document.getElementById('input-title') as HTMLInputElement;
    const dateInput = document.getElementById('input-date') as HTMLInputElement;
    const splitInput = document.getElementById('input-split-type') as HTMLInputElement;

    const amount = parseInt(amountInput.value, 10);
    if (isNaN(amount) || amount <= 0) {
      showToast('1円以上の金額を入力してください', 'error');
      return;
    }

    if (amount > 99999999) {
      showToast('金額が大きすぎます (9,999万円まで)', 'error');
      return;
    }

    isSubmitting = true;
    if (btnHeaderSave) {
      btnHeaderSave.disabled = true;
      btnHeaderSave.classList.add('opacity-60', 'pointer-events-none');
    }
    if (btnSubmitExpense) {
      btnSubmitExpense.disabled = true;
      btnSubmitExpense.classList.add('opacity-70', 'cursor-not-allowed');
    }

    try {
      const expenseDate = dateInput.value || new Date().toISOString().split('T')[0];
      const inputExpenseId = (document.getElementById('input-expense-id') as HTMLInputElement)?.value;
      const splitType = (splitInput?.value as SplitType) || 'ratio';
      const tagsInput = document.getElementById('input-tags') as HTMLInputElement;
      const parsedTags = parseTagsInput(tagsInput?.value || '');

      if (inputExpenseId) {
        // 既存の支出を編集・更新
        const targetId = sentIds.get(inputExpenseId) ?? inputExpenseId;
        const existing = expenses.find((e) => e.id === inputExpenseId || e.id === targetId);
        const payload: Expense = {
          id: targetId,
          household_id: household.id,
          title: titleInput.value.trim().slice(0, 100),
          amount: amount,
          category: (catInput.value as CategoryType) || 'food',
          paid_by_name: payerInput.value || household.user1_name,
          expense_date: expenseDate,
          is_settled: existing ? existing.is_settled : false,
          split_type: splitType,
          tags: parsedTags,
          created_at: existing ? existing.created_at : new Date().toISOString(),
        };

        const localPayload = { ...payload, id: inputExpenseId };
        let sent = false;
        let sendFailed = false;
        if (SyncQueueService.updateUnsentCreate(inputExpenseId, payload)) {
          LocalStorageService.updateExpense(localPayload);
          expenses = LocalStorageService.getExpenses();
        } else if (isCloudSyncActive && isOnline) {
          sent = await sendExpenseWrite(targetId, () => SupabaseService.updateExpense(payload));
          if (sent) {
            expenses = await SupabaseService.getExpenses();
          } else {
            sendFailed = true;
            SyncQueueService.enqueue('update_expense', payload);
            LocalStorageService.updateExpense(localPayload);
            expenses = LocalStorageService.getExpenses();
          }
        } else {
          if (isCloudSyncActive) {
            SyncQueueService.enqueue('update_expense', payload);
          }
          LocalStorageService.updateExpense(localPayload);
          expenses = LocalStorageService.getExpenses();
        }

        const enteredYM = expenseDate.substring(0, 7);
        selectedYearMonth = enteredYM;
        selectedTag = null;

        closeModal();
        renderApp();
        showToast(
          `¥${amount.toLocaleString()} の支出内容を更新しました${sendFailed ? '（未送信。後で同期します）' : ' ✏️'}`
        );
        if (sent) void resendPending();
      } else {
        // 新規登録
        const payload = {
          household_id: household.id,
          title: titleInput.value.trim().slice(0, 100),
          amount: amount,
          category: (catInput.value as CategoryType) || 'food',
          paid_by_name: payerInput.value || household.user1_name,
          expense_date: expenseDate,
          is_settled: false,
          split_type: splitType,
          tags: parsedTags,
        };

        let sent = false;
        if (isCloudSyncActive && isOnline) {
          try {
            const added = await SupabaseService.addExpense(payload);
            if (added) {
              sent = true;
              expenses = await SupabaseService.getExpenses();
            } else {
              queueNewExpense(payload);
              expenses = LocalStorageService.getExpenses();
            }
          } catch (e) {
            console.warn('Online add failed, enqueuing', e);
            queueNewExpense(payload);
            expenses = LocalStorageService.getExpenses();
          }
        } else {
          if (isCloudSyncActive) {
            queueNewExpense(payload);
          } else {
            LocalStorageService.addExpense(payload);
          }
          expenses = LocalStorageService.getExpenses();
        }

        // 入力した日付の月に自動移動して確認できるようにする
        const enteredYM = expenseDate.substring(0, 7);
        selectedYearMonth = enteredYM;
        selectedTag = null;

        closeModal();
        renderApp();
        showToast(`¥${amount.toLocaleString()} の支出を記録しました 🎉`);
        if (sent) void resendPending();
      }
    } catch (err) {

      console.error('Failed to submit expense', err);
      showToast('記録に失敗しました。もう一度お試しください', 'error');
    } finally {
      isSubmitting = false;
      if (btnHeaderSave) {
        btnHeaderSave.disabled = false;
        btnHeaderSave.classList.remove('opacity-60', 'pointer-events-none');
      }
      if (btnSubmitExpense) {
        btnSubmitExpense.disabled = false;
        btnSubmitExpense.classList.remove('opacity-70', 'cursor-not-allowed');
      }
    }
  });

  // 5.5 支出編集ボタン
  document.querySelectorAll<HTMLButtonElement>('[data-edit-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.editId;
      if (id) openModal(id);
    });
  });

  // 6. 支出削除ボタン
  document.querySelectorAll<HTMLButtonElement>('[data-delete-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.deleteId;
      if (!id) return;
      if (confirm('この支出を削除しますか？')) {
        const targetId = sentIds.get(id) ?? id;
        let sent = false;
        let sendFailed = false;
        if (SyncQueueService.removeUnsentCreate(id)) {
          LocalStorageService.deleteExpense(id);
          expenses = LocalStorageService.getExpenses();
        } else if (isCloudSyncActive && isOnline) {
          sent = await sendExpenseWrite(targetId, () => SupabaseService.deleteExpense(targetId));
          if (sent) {
            expenses = await SupabaseService.getExpenses();
          } else {
            sendFailed = true;
            SyncQueueService.enqueue('delete_expense', { id: targetId });
            LocalStorageService.deleteExpense(id);
            expenses = LocalStorageService.getExpenses();
          }
        } else {
          if (isCloudSyncActive) {
            SyncQueueService.enqueue('delete_expense', { id: targetId });
          }
          LocalStorageService.deleteExpense(id);
          expenses = LocalStorageService.getExpenses();
        }
        selectedTag = null;
        renderApp();
        showToast(sendFailed ? '支出を削除しました（未送信。後で同期します）' : '支出を削除しました');
        if (sent) void resendPending();
      }
    });
  });

  // 7. LINE請求文面コピー
  const btnCopyLine = document.getElementById('btn-copy-line');
  btnCopyLine?.addEventListener('click', async () => {
    const text = generateLineSettlementText(settlementSummary, household, selectedMonthLabel);
    try {
      await navigator.clipboard.writeText(text);
      showToast('LINE請求文をクリップボードにコピーしました！ 📋');
    } catch (err) {
      console.warn('Clipboard API error, fallback prompt', err);
      prompt('以下のテキストをコピーしてください:', text);
    }
  });

  // 8. 精算完了 / 取消ボタン (選択月の精算状態を切り替え、精算ログを同期)
  const btnSettleAll = document.getElementById('btn-settle-all');
  btnSettleAll?.addEventListener('click', async () => {
    const action = btnSettleAll.dataset.action;
    // 送信を待つ間に表示月が切り替わっても、押した月を対象にする
    const yearMonth = selectedYearMonth;
    if (action !== 'unsettle' && unsettledCountInMonth === 0) {
      showToast(`${selectedMonthLabel}に未精算の支出はありません`, 'info');
      return;
    }
    const monthKey = `${household.id}|${yearMonth}`;
    const opSeq = (monthOpSeq.get(monthKey) ?? 0) + 1;
    monthOpSeq.set(monthKey, opSeq);
    const isLatestMonthOp = () => monthOpSeq.get(monthKey) === opSeq;
    const logOpSeq = (monthLogOpSeq.get(monthKey) ?? 0) + 1;
    monthLogOpSeq.set(monthKey, logOpSeq);
    const isLatestMonthLogOp = () => monthLogOpSeq.get(monthKey) === logOpSeq;

    // 精算を取り消す場合 (未精算に戻す & その月の履歴も削除)
    if (action === 'unsettle') {
      if (isCloudSyncActive && isOnline) {
        try {
          const success = await sendMonthWrite(household.id, yearMonth, () =>
            SupabaseService.unsettleMonth(household.id, yearMonth)
          );
          if (!success) {
            throw new Error(`Supabase unsettleMonth returned false for ${yearMonth}`);
          }
          SyncQueueService.setPendingSettled(household.id, yearMonth, false);
          const logDeleted = await SupabaseService.deleteSettlementLogByMonth(household.id, yearMonth);
          if (!logDeleted && isLatestMonthLogOp()) {
            SyncQueueService.enqueue('delete_settlement_log_by_month', { householdId: household.id, yearMonth });
          }
          expenses = await SupabaseService.getExpenses();
          const fetchedLogs = await SupabaseService.fetchSettlementLogs();
          settlementLogs =
            fetchedLogs !== null
              ? excludePendingDeletedLogs(fetchedLogs, household.id)
              : settlementLogs.filter((l) => l.year_month !== yearMonth);
          LocalStorageService.unsettleMonth(yearMonth);
          LocalStorageService.deleteSettlementLogByMonth(yearMonth);
          void resendPending();
        } catch (e) {
          console.warn('Online unsettle failed, fallback to local storage and queue', e);
          if (isLatestMonthOp()) {
            SyncQueueService.setPendingSettled(household.id, yearMonth, false);
            SyncQueueService.enqueue('unsettle_month', { householdId: household.id, yearMonth });
          }
          if (isLatestMonthLogOp()) {
            SyncQueueService.enqueue('delete_settlement_log_by_month', { householdId: household.id, yearMonth });
          }
          LocalStorageService.unsettleMonth(yearMonth);
          LocalStorageService.deleteSettlementLogByMonth(yearMonth);
          expenses = LocalStorageService.getExpenses();
          settlementLogs = isCloudSyncActive
            ? settlementLogs.filter((l) => l.year_month !== yearMonth)
            : LocalStorageService.getSettlementLogs();
        }
      } else {
        if (isCloudSyncActive) {
          SyncQueueService.setPendingSettled(household.id, yearMonth, false);
          SyncQueueService.enqueue('unsettle_month', { householdId: household.id, yearMonth });
          SyncQueueService.enqueue('delete_settlement_log_by_month', { householdId: household.id, yearMonth });
        }
        LocalStorageService.unsettleMonth(yearMonth);
        LocalStorageService.deleteSettlementLogByMonth(yearMonth);
        expenses = LocalStorageService.getExpenses();
        settlementLogs = isCloudSyncActive
          ? settlementLogs.filter((l) => l.year_month !== yearMonth)
          : LocalStorageService.getSettlementLogs();
      }
      renderApp();
      showToast(`${selectedMonthLabel}の精算を取り消しました ↩️`);
      return;
    }

    const monthlyExps = expenses.filter((e) => e.expense_date.startsWith(yearMonth));
    const u1TotalPaid = monthlyExps
      .filter((e) => e.paid_by_name === household.user1_name)
      .reduce((sum, e) => sum + e.amount, 0);
    const u2TotalPaid = monthlyExps
      .filter((e) => e.paid_by_name === household.user2_name)
      .reduce((sum, e) => sum + e.amount, 0);

    const logData = {
      household_id: household.id,
      year_month: yearMonth,
      settled_at: new Date().toISOString(),
      sender_name: settlementSummary.senderName || household.user2_name,
      receiver_name: settlementSummary.receiverName || household.user1_name,
      amount: settlementSummary.transferAmount,
      total_amount: settlementSummary.totalAmount,
      expense_count: unsettledCountInMonth,
      user1_name: household.user1_name,
      user1_amount: u1TotalPaid,
      user2_name: household.user2_name,
      user2_amount: u2TotalPaid,
    };

    if (isCloudSyncActive && isOnline) {
      try {
        const success = await sendMonthWrite(household.id, yearMonth, () =>
          SupabaseService.settleMonth(household.id, yearMonth)
        );
        if (!success) {
          throw new Error(`Supabase settleMonth returned false for ${yearMonth}`);
        }
        SyncQueueService.setPendingSettled(household.id, yearMonth, true);
        const logSaved = await SupabaseService.addSettlementLog(logData);
        if (!logSaved && isLatestMonthLogOp()) {
          SyncQueueService.enqueue('add_settlement_log', logData);
        }
        expenses = await SupabaseService.getExpenses();
        const fetchedLogs = await SupabaseService.fetchSettlementLogs();
        if (fetchedLogs !== null) {
          settlementLogs = excludePendingDeletedLogs(fetchedLogs, household.id);
        }
        LocalStorageService.settleMonth(yearMonth);
        LocalStorageService.addSettlementLog(logData);
        void resendPending();
      } catch (e) {
        console.warn('Online settle failed, fallback to local storage and queue', e);
        if (isLatestMonthOp()) {
          SyncQueueService.setPendingSettled(household.id, yearMonth, true);
          SyncQueueService.enqueue('settle_month', { householdId: household.id, yearMonth });
        }
        if (isLatestMonthLogOp()) {
          SyncQueueService.enqueue('add_settlement_log', logData);
        }
        LocalStorageService.settleMonth(yearMonth);
        LocalStorageService.addSettlementLog(logData);
        expenses = LocalStorageService.getExpenses();
        settlementLogs = LocalStorageService.getSettlementLogs();
      }
    } else {
      if (isCloudSyncActive) {
        SyncQueueService.setPendingSettled(household.id, yearMonth, true);
        SyncQueueService.enqueue('settle_month', { householdId: household.id, yearMonth });
        SyncQueueService.enqueue('add_settlement_log', logData);
      }
      LocalStorageService.settleMonth(yearMonth);
      LocalStorageService.addSettlementLog(logData);
      expenses = LocalStorageService.getExpenses();
      settlementLogs = LocalStorageService.getSettlementLogs();
    }
    showAllExpenses = true; // 精算後も支出一覧を消さずに表示
    renderApp();
    showToast(`${selectedMonthLabel}の精算を完了＆履歴に記録しました！✨`);
  });

  // 9. 支出リスト表示切替（未精算のみ / すべて）
  const btnToggleShowAll = document.getElementById('btn-toggle-show-all');
  btnToggleShowAll?.addEventListener('click', () => {
    showAllExpenses = !showAllExpenses;
    renderApp();
  });

  // 10. 設定モーダル開閉
  const btnOpenSettings = document.getElementById('btn-open-settings');
  const btnCloseSettings = document.getElementById('btn-close-settings');
  const settingsModalOverlay = document.getElementById('settings-modal-overlay');

  btnOpenSettings?.addEventListener('click', () => {
    settingsModalOverlay?.classList.remove('hidden');
  });

  btnCloseSettings?.addEventListener('click', () => {
    settingsModalOverlay?.classList.add('hidden');
  });

  settingsModalOverlay?.addEventListener('click', (e) => {
    if (e.target === settingsModalOverlay) settingsModalOverlay.classList.add('hidden');
  });

  // 負担割合スライダー連動
  const ratioSlider = document.getElementById('settings-ratio-slider') as HTMLInputElement;
  const ratioDisplay = document.getElementById('settings-ratio-display');
  const user1Input = document.getElementById('settings-user1-name') as HTMLInputElement;
  const user2Input = document.getElementById('settings-user2-name') as HTMLInputElement;

  const updateRatioDisplay = () => {
    if (!ratioSlider || !ratioDisplay || !user1Input || !user2Input) return;
    const r1 = parseInt(ratioSlider.value, 10);
    const r2 = 100 - r1;
    const u1 = user1Input.value.trim() || 'メンバー1';
    const u2 = user2Input.value.trim() || 'メンバー2';
    ratioDisplay.textContent = `${u1} ${r1}% : ${u2} ${r2}%`;
  };

  ratioSlider?.addEventListener('input', updateRatioDisplay);
  user1Input?.addEventListener('input', updateRatioDisplay);
  user2Input?.addEventListener('input', updateRatioDisplay);

  // 11. 世帯設定フォーム保存
  const formSettings = document.getElementById('form-settings') as HTMLFormElement;
  formSettings?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const r1 = parseInt(ratioSlider.value, 10);
    const r2 = 100 - r1;

    const prevUser1 = household.user1_name;
    const prevUser2 = household.user2_name;
    const newUser1 = user1Input.value.trim() || '夫';
    const newUser2 = user2Input.value.trim() || '妻';

    household = {
      ...household,
      user1_name: newUser1,
      user2_name: newUser2,
      ratio_user1: r1,
      ratio_user2: r2,
    };

    // 名前の変更があれば過去の支出履歴の立替者名も一括更新
    let renamed = false;
    if (prevUser1 !== newUser1) {
      if (isCloudSyncActive) {
        await SupabaseService.renamePayer(household.id, prevUser1, newUser1);
      } else {
        LocalStorageService.renamePayer(prevUser1, newUser1);
      }
      renamed = true;
    }

    if (prevUser2 !== newUser2) {
      if (isCloudSyncActive) {
        await SupabaseService.renamePayer(household.id, prevUser2, newUser2);
      } else {
        LocalStorageService.renamePayer(prevUser2, newUser2);
      }
      renamed = true;
    }

    if (isCloudSyncActive) {
      await SupabaseService.updateHousehold(household);
      expenses = await SupabaseService.getExpenses();
    } else {
      LocalStorageService.saveHousehold(household);
      expenses = LocalStorageService.getExpenses();
    }

    settingsModalOverlay?.classList.add('hidden');
    renderApp();
    if (renamed) {
      showToast('世帯設定と過去の支出履歴の名前を更新しました ⚙️');
    } else {
      showToast('世帯設定を保存しました ⚙️');
    }
  });


  // 12. 世帯招待コードのコピー
  const btnCopyJoinCode = document.getElementById('btn-copy-join-code');
  btnCopyJoinCode?.addEventListener('click', async () => {
    const code = btnCopyJoinCode.dataset.code;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      showToast(`招待コード【${code}】をコピーしました！`);
    } catch {
      prompt('招待コード:', code);
    }
  });

  // 13. 世帯参加（招待コード入力）
  const btnJoinHousehold = document.getElementById('btn-join-household');
  const inputJoinCode = document.getElementById('input-join-code') as HTMLInputElement;
  btnJoinHousehold?.addEventListener('click', async () => {
    const code = inputJoinCode?.value.trim();
    if (!code) {
      showToast('招待コードを入力してください', 'error');
      return;
    }
    if (!isCloudSyncActive) {
      showToast('先にSupabase連携を行ってください', 'error');
      return;
    }

    showToast('世帯を検索中...', 'info');
    const joined = await SupabaseService.joinHouseholdByCode(code, household.user2_name);
    if (joined) {
      household = joined;
      expenses = await SupabaseService.getExpenses();
      settingsModalOverlay?.classList.add('hidden');
      renderApp();
      showToast(`世帯「${joined.name}」に参加しました！🎉`);
    } else {
      showToast('指定された招待コードの世帯が見つかりませんでした', 'error');
    }
  });

  // 14. Supabase設定保存フォーム
  const formSupabase = document.getElementById('form-supabase-config') as HTMLFormElement;
  formSupabase?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const urlInput = document.getElementById('supabase-url') as HTMLInputElement;
    const keyInput = document.getElementById('supabase-anon-key') as HTMLInputElement;
    const submitBtn = formSupabase.querySelector('button[type="submit"]') as HTMLButtonElement | null;

    const url = urlInput.value.trim().replace(/\/+$/, '');
    const anonKey = keyInput.value.trim();

    if (submitBtn) submitBtn.disabled = true;
    needsCloudReconnect = false;
    saveSupabaseConfig({ url, anonKey });
    showToast('Supabase接続をテスト中...', 'info');

    let result: Awaited<ReturnType<typeof loadData>> | undefined;
    try {
      result = await loadData();
      if (result.stale) return;
      renderApp();

      if (result.success && isCloudSyncActive) {
        settingsModalOverlay?.classList.add('hidden');
        showToast('Supabaseクラウド同期が有効になりました！🟢');
      } else {
        showToast(result.errorMsg || '接続に失敗しました。URLとキーを確認してください', 'error');
      }
    } finally {
      if (submitBtn && !result?.stale) submitBtn.disabled = false;
    }
  });

  // 15. Supabase接続解除
  const btnDisconnect = document.getElementById('btn-disconnect-supabase');
  btnDisconnect?.addEventListener('click', () => {
    if (confirm('Supabaseとの連携を解除し、ローカルモードに戻しますか？')) {
      SupabaseService.unsubscribe();
      clearSupabaseConfig();
      isCloudSyncActive = false;
      needsCloudReconnect = false;
      household = LocalStorageService.getHousehold();
      expenses = LocalStorageService.getExpenses();
      settingsModalOverlay?.classList.add('hidden');
      renderApp();
      showToast('ローカルモードに切り替えました');
    }
  });

  // 16. ローカルデータリセット
  const btnResetData = document.getElementById('btn-reset-data');
  btnResetData?.addEventListener('click', () => {
    if (confirm('ローカルデータをサンプル状態にリセットしますか？')) {
      LocalStorageService.resetAll();
      household = LocalStorageService.getHousehold();
      expenses = LocalStorageService.getExpenses();
      selectedYearMonth = getCurrentYearMonth();
      settingsModalOverlay?.classList.add('hidden');
      renderApp();
      showToast('サンプルデータに初期化しました');
    }
  });

  // 17. アプリ手動更新（PWAキャッシュ破棄＆最新版取得）
  const btnAppUpdate = document.getElementById('btn-app-update') as HTMLButtonElement | null;
  btnAppUpdate?.addEventListener('click', async () => {
    btnAppUpdate.disabled = true;
    btnAppUpdate.innerHTML = `
      <svg class="animate-spin h-3.5 w-3.5 text-[#52796f]" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
      </svg>
      <span>最新版を確認中...</span>
    `;

    showToast('最新版のアプリを確認・更新中...', 'info');

    try {
      // 1. Service Worker の更新チェック
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const reg of registrations) {
          await reg.update().catch(() => {});
        }
      }

      // 2. CacheStorage の全キャッシュ破棄
      if ('caches' in window) {
        const cacheKeys = await caches.keys();
        await Promise.all(cacheKeys.map((key) => caches.delete(key)));
      }

      showToast('最新版を再読み込みします', 'success');

      // トースト表示後にリロード（キャッシュバスターを付与）
      setTimeout(() => {
        const url = new URL(window.location.href);
        url.searchParams.set('_t', Date.now().toString());
        window.location.replace(url.toString());
      }, 500);
    } catch (e) {
      console.error('App update failed', e);
      showToast('キャッシュ更新に失敗しました。再読込します', 'error');
      setTimeout(() => {
        window.location.reload();
      }, 800);
    }
  });

  // 18. 精算履歴モーダル開閉 & 削除
  const btnOpenHistory = document.getElementById('btn-open-settlement-history');
  const btnCloseHistory = document.getElementById('btn-close-settlement-history');
  const historyModalOverlay = document.getElementById('settlement-history-modal-overlay');

  btnOpenHistory?.addEventListener('click', () => {
    historyModalOverlay?.classList.remove('hidden');
  });

  btnCloseHistory?.addEventListener('click', () => {
    historyModalOverlay?.classList.add('hidden');
  });

  historyModalOverlay?.addEventListener('click', (e) => {
    if (e.target === historyModalOverlay) historyModalOverlay.classList.add('hidden');
  });

  document.querySelectorAll<HTMLButtonElement>('.btn-delete-log').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.deleteLogId;
      if (!id) return;
      if (confirm('この精算履歴を削除しますか？')) {
        const targetLog = settlementLogs.find((l) => l.id === id);
        const householdId = targetLog?.household_id || household.id;
        const yearMonth = targetLog?.year_month;
        const isLocalLog = isLocalOnlyHouseholdId(householdId) || id.startsWith('local-');
        let sent = false;
        let sendFailed = false;
        if (isCloudSyncActive && yearMonth && !isLocalLog) {
          const monthKey = `${householdId}|${yearMonth}`;
          const logOpSeq = (monthLogOpSeq.get(monthKey) ?? 0) + 1;
          monthLogOpSeq.set(monthKey, logOpSeq);
          const isLatestMonthLogOp = () => monthLogOpSeq.get(monthKey) === logOpSeq;

          if (isOnline) {
            sent = await sendMonthLogDelete(householdId, yearMonth);
            if (sent) {
              const fetched = await SupabaseService.fetchSettlementLogs();
              settlementLogs =
                fetched !== null
                  ? excludePendingDeletedLogs(fetched, household.id)
                  : settlementLogs.filter((l) => l.id !== id && l.year_month !== yearMonth);
              LocalStorageService.deleteSettlementLog(id);
              LocalStorageService.deleteSettlementLogByMonth(yearMonth);
            } else {
              sendFailed = true;
              if (isLatestMonthLogOp()) {
                SyncQueueService.enqueue('delete_settlement_log_by_month', { householdId, yearMonth });
              }
              LocalStorageService.deleteSettlementLog(id);
              LocalStorageService.deleteSettlementLogByMonth(yearMonth);
              settlementLogs = settlementLogs.filter((l) => l.id !== id && l.year_month !== yearMonth);
            }
          } else {
            SyncQueueService.enqueue('delete_settlement_log_by_month', { householdId, yearMonth });
            LocalStorageService.deleteSettlementLog(id);
            LocalStorageService.deleteSettlementLogByMonth(yearMonth);
            settlementLogs = settlementLogs.filter((l) => l.id !== id && l.year_month !== yearMonth);
          }
        } else {
          LocalStorageService.deleteSettlementLog(id);
          if (yearMonth) LocalStorageService.deleteSettlementLogByMonth(yearMonth);
          settlementLogs = settlementLogs.filter((l) => l.id !== id && (!yearMonth || l.year_month !== yearMonth));
        }
        renderApp();
        showToast(sendFailed ? '精算履歴を削除しました（未送信。後で同期します）' : '精算履歴を削除しました');
        if (sent) void resendPending();
      }
    });
  });

  // 精算履歴アイテムクリックで該当月の画面へジャンプ
  document.querySelectorAll<HTMLElement>('.settlement-history-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      // 削除ボタンが押された場合はジャンプしない
      if ((e.target as HTMLElement).closest('.btn-delete-log')) return;

      const ym = item.dataset.jumpYm;
      if (ym) {
        selectedYearMonth = ym;
        historyModalOverlay?.classList.add('hidden');
        renderApp();
        showToast(`${ym} の精算画面に移動しました 📅`);
      }
    });
  });

  // 19. 固定費モーダル開閉 & 追加 & 削除 & 一括反映
  const btnOpenRecurring = document.getElementById('btn-open-recurring-modal');
  const btnCloseRecurring = document.getElementById('btn-close-recurring');
  const recurringModalOverlay = document.getElementById('recurring-modal-overlay');

  btnOpenRecurring?.addEventListener('click', () => {
    settingsModalOverlay?.classList.add('hidden');
    recurringModalOverlay?.classList.remove('hidden');
  });

  btnCloseRecurring?.addEventListener('click', () => {
    recurringModalOverlay?.classList.add('hidden');
  });

  recurringModalOverlay?.addEventListener('click', (e) => {
    if (e.target === recurringModalOverlay) recurringModalOverlay.classList.add('hidden');
  });

  // 固定費追加フォーム
  const formAddRecurring = document.getElementById('form-add-recurring') as HTMLFormElement;
  formAddRecurring?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const titleInput = document.getElementById('recurring-title') as HTMLInputElement;
    const amountInput = document.getElementById('recurring-amount') as HTMLInputElement;
    const catSelect = document.getElementById('recurring-category') as HTMLSelectElement;
    const payerSelect = document.getElementById('recurring-payer') as HTMLSelectElement;
    const splitSelect = document.getElementById('recurring-split') as HTMLSelectElement;

    const title = titleInput?.value.trim();
    const amount = parseInt(amountInput?.value || '0', 10);
    const category = (catSelect?.value as CategoryType) || 'utility';
    const paidBy = payerSelect?.value || household.user1_name;
    const splitType = (splitSelect?.value as SplitType) || 'ratio';

    if (!title || isNaN(amount) || amount <= 0) {
      showToast('正しい固定費の名称と金額を入力してください', 'error');
      return;
    }

    const newTemplate = {
      household_id: household.id,
      title,
      amount,
      category,
      paid_by_name: paidBy,
      split_type: splitType,
      day_of_month: 1,
    };

    if (isCloudSyncActive && isOnline) {
      try {
        const added = await SupabaseService.addRecurringTemplate(newTemplate);
        if (added) {
          const fetched = await SupabaseService.fetchRecurringTemplates();
          recurringTemplates =
            fetched !== null
              ? excludePendingDeletedRecurring(fetched)
              : excludePendingDeletedRecurring([...recurringTemplates, added]);
        } else {
          LocalStorageService.addRecurringTemplate(newTemplate);
          recurringTemplates = LocalStorageService.getRecurringTemplates();
        }
      } catch (err) {
        LocalStorageService.addRecurringTemplate(newTemplate);
        recurringTemplates = LocalStorageService.getRecurringTemplates();
      }
    } else {
      LocalStorageService.addRecurringTemplate(newTemplate);
      recurringTemplates = LocalStorageService.getRecurringTemplates();
    }

    renderApp();
    showToast(`固定費「${title}」を登録しました 📌`);
    document.getElementById('recurring-modal-overlay')?.classList.remove('hidden');
  });

  // 固定費削除ボタン
  document.querySelectorAll<HTMLButtonElement>('.btn-delete-recurring').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.deleteRecurringId;
      if (!id) return;
      if (confirm('この固定費テンプレートを削除しますか？')) {
        let sent = false;
        let sendFailed = false;
        if (isCloudSyncActive && !isLocalOnlyRecurringId(id)) {
          if (isOnline) {
            sent = await sendRecurringDelete(id);
            if (sent) {
              const fetched = await SupabaseService.fetchRecurringTemplates();
              recurringTemplates =
                fetched !== null
                  ? excludePendingDeletedRecurring(fetched)
                  : recurringTemplates.filter((t) => t.id !== id);
              LocalStorageService.deleteRecurringTemplate(id);
            } else {
              sendFailed = true;
              SyncQueueService.enqueue('delete_recurring', { id });
              LocalStorageService.deleteRecurringTemplate(id);
              recurringTemplates = recurringTemplates.filter((t) => t.id !== id);
            }
          } else {
            SyncQueueService.enqueue('delete_recurring', { id });
            LocalStorageService.deleteRecurringTemplate(id);
            recurringTemplates = recurringTemplates.filter((t) => t.id !== id);
          }
        } else {
          LocalStorageService.deleteRecurringTemplate(id);
          recurringTemplates = isCloudSyncActive
            ? recurringTemplates.filter((t) => t.id !== id)
            : LocalStorageService.getRecurringTemplates();
        }
        renderApp();
        showToast(sendFailed ? '固定費を削除しました（未送信。後で同期します）' : '固定費を削除しました');
        document.getElementById('recurring-modal-overlay')?.classList.remove('hidden');
        if (sent) void resendPending();
      }
    });
  });

  // 今月への固定費一括反映
  const btnApplyRecurring = document.getElementById('btn-apply-recurring-to-month');
  btnApplyRecurring?.addEventListener('click', async () => {
    if (recurringTemplates.length === 0) return;

    const monthlyExps = filterExpensesByMonth(expenses, selectedYearMonth);
    const existingTitles = new Set(monthlyExps.map((e) => e.title));
    const toAdd = recurringTemplates.filter((t) => !existingTitles.has(t.title));

    if (toAdd.length === 0) {
      showToast(`${selectedYearMonth} にはすべての固定費が既に登録済みです`, 'info');
      return;
    }

    if (confirm(`${selectedYearMonth} の支出に未登録の固定費（${toAdd.length}件）を一括反映しますか？`)) {
      const defaultDate = `${selectedYearMonth}-01`;
      for (const t of toAdd) {
        const payload = {
          household_id: household.id,
          title: t.title,
          amount: t.amount,
          category: t.category,
          paid_by_name: t.paid_by_name,
          expense_date: defaultDate,
          is_settled: false,
          split_type: t.split_type,
        };

        if (isCloudSyncActive && isOnline) {
          try {
            await SupabaseService.addExpense(payload);
          } catch (e) {
            queueNewExpense(payload);
          }
        } else if (isCloudSyncActive) {
          queueNewExpense(payload);
        } else {
          LocalStorageService.addExpense(payload);
        }
      }

      if (isCloudSyncActive && isOnline) {
        expenses = await SupabaseService.getExpenses();
      } else {
        expenses = LocalStorageService.getExpenses();
      }

      recurringModalOverlay?.classList.add('hidden');
      renderApp();
      showToast(`${selectedYearMonth} に固定費 ${toAdd.length}件 を反映しました！✨`);
    }
  });

  // 20. CSVデータ出力
  const btnExportCsvMonth = document.getElementById('btn-export-csv-month');
  btnExportCsvMonth?.addEventListener('click', () => {
    const monthlyExps = filterExpensesByMonth(expenses, selectedYearMonth);
    if (monthlyExps.length === 0) {
      showToast(`${selectedYearMonth} の支出データがありません`, 'error');
      return;
    }
    const filename = `pairpay_expenses_${selectedYearMonth}.csv`;
    downloadExpensesCsv(monthlyExps, household, filename);
    showToast(`${filename} をダウンロードしました 📥`);
  });

  const btnExportCsvAll = document.getElementById('btn-export-csv-all');
  btnExportCsvAll?.addEventListener('click', () => {
    if (expenses.length === 0) {
      showToast('支出データがありません', 'error');
      return;
    }
    const todayStr = new Date().toISOString().split('T')[0];
    const filename = `pairpay_expenses_all_${todayStr}.csv`;
    downloadExpensesCsv(expenses, household, filename);
    showToast(`${filename} をダウンロードしました 📥`);
  });
}

// オフライン同期キューの送信処理
async function flushSyncQueue() {
  if (!isCloudSyncActive || !isOnline) return;

  const count = SyncQueueService.getPendingCount();
  if (count === 0) return;

  let followUp = false; // 追加の送信中に編集・削除され、続けて送るものがある
  const execute = async (item: SyncQueueItem) => {
    const householdId = item.payload.householdId ?? item.payload.household_id;
    const yearMonth = item.payload.yearMonth ?? item.payload.year_month;
    // 月の操作だけが年月を持つ
    if (yearMonth && directMonthWrites.has(`${householdId}|${yearMonth}`)) return false;
    if (
      (item.action === 'add_settlement_log' || item.action === 'delete_settlement_log_by_month') &&
      directMonthLogWrites.has(`${householdId}|${yearMonth}`)
    ) {
      return false;
    }
    // 編集は月を持たないので支出日から求める。直接送信中の月の編集は送らない (成功後に整えた値を後で送る)
    if (item.action === 'update_expense' && directMonthWrites.has(`${householdId}|${String(item.payload.expense_date).slice(0, 7)}`)) return false;
    switch (item.action) {
      case 'create_expense': {
        const sentPayload = JSON.stringify(item.payload);
        const added = await SupabaseService.addExpense(item.payload);
        if (!added) return false;
        if (item.localId) {
          sentIds.set(item.localId, added.id);
          const current = SyncQueueService.find(item.id);
          if (!current) {
            SyncQueueService.enqueue('delete_expense', { id: added.id });
            followUp = true;
          } else if (JSON.stringify(current.payload) !== sentPayload) {
            SyncQueueService.enqueue('update_expense', { ...current.payload, id: added.id });
            followUp = true;
          }
        }
        return true;
      }
      case 'update_expense':
        if (directWrites.has(item.payload.id)) return false;
        return await SupabaseService.updateExpense(item.payload);
      case 'delete_expense':
        if (directWrites.has(item.payload.id)) return false;
        return await SupabaseService.deleteExpense(item.payload.id);
      case 'settle_month':
        return await SupabaseService.settleMonth(item.payload.householdId, item.payload.yearMonth);
      case 'unsettle_month':
        return await SupabaseService.unsettleMonth(item.payload.householdId, item.payload.yearMonth);
      case 'add_settlement_log':
        return !!(await SupabaseService.addSettlementLog(item.payload));
      case 'delete_settlement_log_by_month':
        if (isLocalOnlyHouseholdId(item.payload.householdId)) {
          SyncQueueService.dequeue(item.id);
          return false;
        }
        return await SupabaseService.deleteSettlementLogByMonth(item.payload.householdId, item.payload.yearMonth);
      case 'save_recurring':
        return !!(await SupabaseService.addRecurringTemplate(item.payload));
      case 'delete_recurring':
        if (isLocalOnlyRecurringId(item.payload.id)) {
          SyncQueueService.dequeue(item.id);
          return false;
        }
        if (directRecurringDeletes.has(item.payload.id)) return false;
        return await SupabaseService.deleteRecurringTemplate(item.payload.id);
      default:
        return true;
    }
  };

  let succeeded = 0;
  do {
    followUp = false;
    succeeded += (await SyncQueueService.processQueue(execute)).succeeded;
  } while (followUp);

  if (succeeded > 0) {
    expenses = await SupabaseService.getExpenses();
    const refetchedLogs = await SupabaseService.fetchSettlementLogs();
    if (refetchedLogs !== null) {
      settlementLogs = excludePendingDeletedLogs(refetchedLogs, household.id);
    }
    const refetchedRecurring = await SupabaseService.fetchRecurringTemplates();
    if (refetchedRecurring !== null) {
      recurringTemplates = excludePendingDeletedRecurring(refetchedRecurring);
    }
    showToast(`オフライン中の変更（${succeeded}件）をクラウド同期しました 🟢`);
  }
  return succeeded;
}

// 起動時にクラウド接続できなかった場合のみ再試行する
async function retryBootCloudConnect(): Promise<boolean> {
  if (!needsCloudReconnect || isCloudSyncActive || !isOnline || !getSupabaseConfig()) {
    return false;
  }
  if (reconnectPromise) return reconnectPromise;
  reconnectPromise = (async () => {
    const result = await loadData();
    if (result.stale) return false;
    if (result.success && isCloudSyncActive) {
      needsCloudReconnect = false;
      return true;
    }
    return false;
  })();
  try {
    return await reconnectPromise;
  } finally {
    reconnectPromise = null;
  }
}

// 画面の操作とは別に再送する。入力画面が開いている間は、入力を消さないよう再描画しない
async function resendPending() {
  const reconnected = await retryBootCloudConnect();
  const flushed = await flushSyncQueue();
  if (!reconnected && !flushed) return;
  const inputOpen = ['expense', 'settings', 'recurring', 'settlement-history'].some(
    (name) => document.getElementById(`${name}-modal-overlay`)?.classList.contains('hidden') === false
  );
  if (!inputOpen) renderApp();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void resendPending();
});

// オンライン・オフラインイベントリスナー
window.addEventListener('online', async () => {
  isOnline = true;
  showToast('オンラインに復帰しました 🌐', 'info');
  await retryBootCloudConnect();
  await flushSyncQueue();
  renderApp();
});

window.addEventListener('offline', () => {
  isOnline = false;
  showToast('オフラインモードで動作中です 📴', 'info');
  renderApp();
});

// アプリケーション初期化
document.addEventListener('DOMContentLoaded', async () => {
  const result = await loadData();
  if (result.stale) return;
  needsCloudReconnect = Boolean(getSupabaseConfig()) && !isCloudSyncActive;
  await flushSyncQueue();
  renderApp();
});
