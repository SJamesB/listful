import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleProp,
  StyleSheet,
  Switch,
  View,
  ViewStyle,
  useWindowDimensions,
} from 'react-native';
import { Modal } from '@/components/Modal';
import DraggableFlatList, { RenderItemParams, ScaleDecorator } from 'react-native-draggable-flatlist';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text } from '@/components/Text';
import { TextInput } from '@/components/TextInput';
import { useSectionEdgeScroll, type EdgesChangeHandler } from '@/hooks/use-section-edge-scroll';
import { storeCoverImage, supabase } from '@/lib/supabase';
import { coverGrid, MAX_DETAIL_COVER_WIDTH } from '@/lib/coverGrid';

const C = {
  text: '#1A1626',
  muted: 'rgba(26,22,38,0.45)',
  accent: '#B45309',
  danger: '#DC2626',
} as const;

const PADDING = 16;
const GAP = 6;
const MODAL_PADDING = 28;
const SEARCH_DEBOUNCE_MS = 400;

type LibraryCategory = 'fiction' | 'non_fiction' | 'graphic_novel';

interface LibraryItem {
  id: string;
  title: string;
  author: string | null;
  year: string | null;
  cover_url: string | null;
  category: LibraryCategory;
  sort_order: number | null;
  read_at: string | null;
  status: 'to_read' | 'read' | null;
  nine_club: boolean;
  nine_club_added_at: string | null;
}

// Edit-form values for one book; strings are as typed and validated on save.
interface BookDraft {
  title: string;
  author: string;
  year: string;
  category: LibraryCategory;
  status: 'to_read' | 'read';
  readDate: string; // YYYY-MM-DD, only used when status is 'read'
  nineClub: boolean;
}

const LIBRARY_COLUMNS =
  'id, title, author, year, cover_url, category, sort_order, read_at, status, nine_club, nine_club_added_at';

interface SearchResult {
  key: string;
  title: string;
  author: string | null;
  year: string | null;
  cover_url: string | null;
  publisher: string | null;
}

export type LibraryBookPageProps =
  | { title: string; mode: 'read'; status: 'to_read' | 'read' }
  | { title: string; mode: 'nine_club' };

type Props = LibraryBookPageProps & { onEdgesChange?: EdgesChangeHandler };

const CATEGORIES: { key: LibraryCategory; label: string }[] = [
  { key: 'fiction', label: 'Fiction' },
  { key: 'non_fiction', label: 'Non-fiction' },
  { key: 'graphic_novel', label: 'Graphic Novel' },
];

const STATUS_OPTIONS: { key: 'to_read' | 'read'; label: string }[] = [
  { key: 'to_read', label: 'To Read' },
  { key: 'read', label: 'Read' },
];

const matchKey = (title: string, author: string | null) =>
  `${title.trim().toLowerCase()}|${(author ?? '').trim().toLowerCase()}`;

const coverUri = (coverUrl: string | null, size: 'M' | 'L' = 'M') => {
  if (!coverUrl || size !== 'L') return coverUrl;
  if (coverUrl.includes('zoom=1')) return coverUrl.replace('zoom=1', 'zoom=3');
  if (coverUrl.endsWith('-M.jpg')) return coverUrl.replace(/-M\.jpg$/, '-L.jpg');
  return coverUrl;
};

// Turns whatever was pasted into a direct image URL where we can: trims it,
// unwraps Google/Bing image-search result links (the real image is in a query
// param), adds a missing scheme and upgrades http to https so the image isn't
// blocked as mixed content on the https site.
const normalizeCoverUrl = (input: string): string | null => {
  let url = input.trim();
  if (!url) return null;
  if (url.startsWith('//')) url = `https:${url}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  try {
    const parsed = new URL(url);
    const wrapped = parsed.searchParams.get('imgurl') ?? parsed.searchParams.get('mediaurl');
    if (wrapped && /^https?:\/\//i.test(wrapped)) url = wrapped;
  } catch {
    // Not parseable: keep as typed and let the preview show it failing.
  }
  return url.replace(/^http:\/\//i, 'https://');
};

// ISO timestamp -> YYYY-MM-DD in local time, for the read-date field.
const toDateInput = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// YYYY-MM-DD -> ISO timestamp (midday local, so the day survives time zones),
// or null if it isn't a real date.
const fromDateInput = (value: string): string | null => {
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  if (d.getMonth() !== Number(m[2]) - 1) return null;
  return d.toISOString();
};

const formatDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '';

const draftFrom = (item: LibraryItem): BookDraft => ({
  title: item.title,
  author: item.author ?? '',
  year: item.year ?? '',
  category: item.category,
  status: item.status ?? 'to_read',
  readDate: toDateInput(item.read_at),
  nineClub: item.nine_club,
});

const isPenguinEdition = (publisher: string | null) => !!publisher && /penguin/i.test(publisher);

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue} numberOfLines={3}>{value}</Text>
    </View>
  );
}

function FilterRow<T extends string>({ options, active, onSelect, style, dark }: {
  options: { key: T; label: string }[];
  active: T;
  onSelect: (key: T) => void;
  style?: StyleProp<ViewStyle>;
  dark?: boolean;
}) {
  return (
    <View style={[styles.filterRow, style]}>
      {options.map((o) => (
        <Pressable
          key={o.key}
          onPress={() => onSelect(o.key)}
          style={[styles.filterChip, dark && styles.filterChipDark, active === o.key && styles.filterChipActive]}
        >
          <Text
            style={[
              styles.filterChipText,
              dark && styles.filterChipTextDark,
              active === o.key && styles.filterChipTextActive,
            ]}
          >
            {o.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

// RN's Modal renders into its own native root on Android, outside the app-level
// SafeAreaProvider's measured view, so useSafeAreaInsets() there reports zero
// unless a SafeAreaProvider is mounted inside the modal itself.
function ReorderSheet({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.reorderSheet, { paddingBottom: insets.bottom + 24 }]}>
      {children}
    </View>
  );
}

export default function LibraryBookPage(props: Props) {
  const { title, mode, onEdgesChange } = props;
  const edgeScroll = useSectionEdgeScroll(onEdgesChange);
  const status = mode === 'read' ? props.status : undefined;
  const [category, setCategory] = useState<LibraryCategory>('fiction');

  const { width, height } = useWindowDimensions();
  const grid = coverGrid(width - PADDING * 2, GAP);
  const coverWidth = grid.width;
  const coverHeight = grid.height;
  const resultGrid = coverGrid(width - MODAL_PADDING * 2, GAP);
  const resultWidth = resultGrid.width;
  const resultHeight = resultGrid.height;
  const coverDetailWidth = Math.min(width * 0.52, MAX_DETAIL_COVER_WIDTH);

  const [items, setItems] = useState<LibraryItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [addedKeys, setAddedKeys] = useState<Set<string>>(new Set());

  const [coverItem, setCoverItem] = useState<LibraryItem | null>(null);
  const [coverQuery, setCoverQuery] = useState('');
  const [coverSearching, setCoverSearching] = useState(false);
  const [coverError, setCoverError] = useState<string | null>(null);
  const [coverResults, setCoverResults] = useState<SearchResult[]>([]);

  const [coverUrlItem, setCoverUrlItem] = useState<LibraryItem | null>(null);
  const [coverUrlInput, setCoverUrlInput] = useState('');
  const [coverUrlStatus, setCoverUrlStatus] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [coverUrlSaveError, setCoverUrlSaveError] = useState<string | null>(null);
  const [coverUrlSaving, setCoverUrlSaving] = useState(false);
  const coverUrlNormalized = normalizeCoverUrl(coverUrlInput);

  const [detailItem, setDetailItem] = useState<LibraryItem | null>(null);
  const [draft, setDraft] = useState<BookDraft | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const [reorderOpen, setReorderOpen] = useState(false);

  const load = useCallback(async () => {
    let q = supabase
      .from('library_items')
      .select(LIBRARY_COLUMNS)
      .eq('category', category);
    q = mode === 'nine_club' ? q.eq('nine_club', true) : q.eq('status', status!);
    const { data } = await q
      .order('sort_order', { ascending: false, nullsFirst: false })
      .order('read_at', { ascending: false, nullsFirst: false });
    if (data) setItems(data as LibraryItem[]);
    setLoading(false);
  }, [mode, status, category]);

  useEffect(() => {
    load();
  }, [load]);

  const existingKeys = useMemo(
    () => new Set(items.map((i) => matchKey(i.title, i.author))),
    [items],
  );

  // Debounced Google Books search
  useEffect(() => {
    if (!searchOpen) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setSearchError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timeout = setTimeout(async () => {
      try {
        const { data, error } = await supabase.functions.invoke('books-search', {
          body: { query: trimmed },
        });
        if (error) throw new Error(error.message);
        if (data?.error) throw new Error(data.error);
        setResults((data?.results ?? []) as SearchResult[]);
        setSearchError(null);
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : String(err));
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timeout);
  }, [query, searchOpen]);

  const openSearch = () => {
    setQuery('');
    setResults([]);
    setSearchError(null);
    setAddedKeys(new Set());
    setSearchOpen(true);
  };

  // Re-reads the book shown in the detail view, e.g. after its cover changed.
  // Fetched by id because an edit can move it off the current page's list.
  const refreshDetail = async (id: string) => {
    const { data } = await supabase.from('library_items').select(LIBRARY_COLUMNS).eq('id', id).maybeSingle();
    setDetailItem((prev) => (prev?.id === id ? ((data as LibraryItem | null) ?? null) : prev));
  };

  const openCoverPicker = (item: LibraryItem) => {
    setCoverResults([]);
    setCoverError(null);
    setCoverItem(item);
    setCoverQuery([item.title, item.author].filter(Boolean).join(' '));
  };

  const closeCoverPicker = () => {
    setCoverItem(null);
    setCoverQuery('');
    setCoverResults([]);
    setCoverError(null);
  };

  const openCoverUrlEditor = (item: LibraryItem) => {
    setCoverUrlItem(item);
    setCoverUrlInput(item.cover_url ?? '');
    setCoverUrlSaveError(null);
  };

  const closeCoverUrlEditor = () => {
    setCoverUrlItem(null);
    setCoverUrlInput('');
    setCoverUrlStatus('idle');
    setCoverUrlSaveError(null);
    setCoverUrlSaving(false);
  };

  useEffect(() => {
    setCoverUrlStatus(coverUrlNormalized ? 'loading' : 'idle');
  }, [coverUrlNormalized]);

  // Saves a copy of the image in our own storage, then points the book at
  // the copy, so the cover doesn't depend on the site it came from.
  const saveCoverUrl = async () => {
    if (!coverUrlItem || coverUrlSaving) return;
    setCoverUrlSaving(true);
    setCoverUrlSaveError(null);
    try {
      const stored = coverUrlNormalized ? await storeCoverImage(coverUrlNormalized, 'library') : null;
      const { error } = await supabase
        .from('library_items')
        .update({ cover_url: stored })
        .eq('id', coverUrlItem.id);
      if (error) throw new Error(error.message);
    } catch (err) {
      setCoverUrlSaveError(err instanceof Error ? err.message : String(err));
      setCoverUrlSaving(false);
      return;
    }
    closeCoverUrlEditor();
    load();
    refreshDetail(coverUrlItem.id);
  };

  // Debounced cover search, scoped to the item being edited
  useEffect(() => {
    if (!coverItem) return;
    const trimmed = coverQuery.trim();
    if (!trimmed) {
      setCoverResults([]);
      setCoverError(null);
      setCoverSearching(false);
      return;
    }
    setCoverSearching(true);
    const timeout = setTimeout(async () => {
      try {
        const { data, error } = await supabase.functions.invoke('books-search', {
          body: { query: trimmed },
        });
        if (error) throw new Error(error.message);
        if (data?.error) throw new Error(data.error);
        setCoverResults(((data?.results ?? []) as SearchResult[]).filter((r) => r.cover_url));
        setCoverError(null);
      } catch (err) {
        setCoverError(err instanceof Error ? err.message : String(err));
        setCoverResults([]);
      } finally {
        setCoverSearching(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timeout);
  }, [coverQuery, coverItem]);

  const selectCover = async (result: SearchResult) => {
    if (!coverItem || !result.cover_url) return;
    const { error } = await supabase
      .from('library_items')
      .update({ cover_url: result.cover_url })
      .eq('id', coverItem.id);
    if (!error) {
      closeCoverPicker();
      load();
      refreshDetail(coverItem.id);
    }
  };

  const addResult = async (result: SearchResult) => {
    const now = new Date().toISOString();
    const maxSortOrder = items.reduce((max, i) => (i.sort_order != null && i.sort_order > max ? i.sort_order : max), -1);
    const payload: Record<string, unknown> = {
      title: result.title,
      author: result.author,
      year: result.year,
      cover_url: result.cover_url,
      category,
      sort_order: maxSortOrder + 1,
    };
    if (mode === 'nine_club') {
      payload.nine_club = true;
      payload.nine_club_added_at = now;
      payload.status = 'read';
      payload.read_at = now;
    } else {
      payload.status = status;
      payload.read_at = status === 'read' ? now : null;
    }
    const { error } = await supabase.from('library_items').insert(payload);
    if (!error) {
      setAddedKeys((prev) => new Set(prev).add(result.key));
      load();
    }
  };

  const openDetail = useCallback((item: LibraryItem) => {
    setDetailItem(item);
    setDraft(null);
  }, []);

  const closeDetail = useCallback(() => {
    setDetailItem(null);
    setDraft(null);
    setEditError(null);
    setConfirmRemove(false);
  }, []);

  const startEdit = () => {
    if (!detailItem) return;
    setDraft(draftFrom(detailItem));
    setEditError(null);
    setConfirmRemove(false);
  };

  const cancelEdit = () => {
    setDraft(null);
    setEditError(null);
    setConfirmRemove(false);
  };

  const updateDraft = (patch: Partial<BookDraft>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setEditError(null);
    setConfirmRemove(false);
  };

  const saveEdit = async () => {
    if (!detailItem || !draft || editSaving) return;
    const item = detailItem;
    const title = draft.title.trim();
    if (!title) {
      setEditError('A book needs a title.');
      return;
    }
    const payload: Record<string, unknown> = {
      title,
      author: draft.author.trim() || null,
      year: draft.year.trim() || null,
      category: draft.category,
    };

    const statusChanged = draft.status !== (item.status ?? 'to_read');
    if (draft.status === 'read') {
      const typed = draft.readDate.trim();
      const readAt = typed ? fromDateInput(typed) : null;
      if (typed && !readAt) {
        setEditError('Read date must be a real date written as YYYY-MM-DD.');
        return;
      }
      if (statusChanged) {
        payload.status = 'read';
        payload.read_at = readAt ?? new Date().toISOString();
      } else if (typed !== toDateInput(item.read_at)) {
        payload.read_at = readAt;
      }
    } else if (statusChanged) {
      payload.status = 'to_read';
      payload.read_at = null;
    }

    if (draft.nineClub !== item.nine_club) {
      payload.nine_club = draft.nineClub;
      payload.nine_club_added_at = draft.nineClub ? new Date().toISOString() : null;
    }

    setEditSaving(true);
    setEditError(null);
    // A book that has just been marked read goes to the top of its Read list.
    if (statusChanged && draft.status === 'read') {
      const { data: maxRow } = await supabase
        .from('library_items')
        .select('sort_order')
        .eq('category', draft.category)
        .eq('status', 'read')
        .order('sort_order', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();
      payload.sort_order = (maxRow?.sort_order ?? -1) + 1;
    }
    const { error } = await supabase.from('library_items').update(payload).eq('id', item.id);
    setEditSaving(false);
    if (error) {
      setEditError(error.message);
      return;
    }
    setDraft(null);
    await refreshDetail(item.id);
    load();
  };

  const removeDetailItem = async () => {
    if (!detailItem) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    const { error } = await supabase.from('library_items').delete().eq('id', detailItem.id);
    if (error) {
      setEditError(error.message);
      return;
    }
    closeDetail();
    load();
  };

  const openReorder = useCallback(() => setReorderOpen(true), []);
  const closeReorder = useCallback(() => setReorderOpen(false), []);

  const onReorderDragEnd = useCallback(async ({ data }: { data: LibraryItem[] }) => {
    setItems(data);
    const count = data.length;
    await Promise.all(
      data.map((item, index) =>
        supabase.from('library_items').update({ sort_order: count - 1 - index }).eq('id', item.id),
      ),
    );
  }, []);

  const renderReorderItem = useCallback(
    ({ item, drag, isActive }: RenderItemParams<LibraryItem>) => (
      <ScaleDecorator>
        <Pressable
          onLongPress={drag}
          delayLongPress={300}
          disabled={isActive}
          style={[styles.reorderRow, isActive && styles.reorderRowActive]}
        >
          {item.cover_url ? (
            <Image source={{ uri: coverUri(item.cover_url)! }} style={styles.reorderThumb} contentFit="cover" />
          ) : (
            <View style={[styles.reorderThumb, styles.coverFallback]}>
              <Text style={{ fontSize: 14 }}>📖</Text>
            </View>
          )}
          <Text style={styles.reorderTitle} numberOfLines={1}>{item.title}</Text>
          <Text style={styles.dragHandleText}>⠿</Text>
        </Pressable>
      </ScaleDecorator>
    ),
    [],
  );

  const renderItem = ({ item }: { item: LibraryItem }) => (
    <Pressable
      style={[styles.coverWrap, { width: coverWidth }]}
      onPress={() => openDetail(item)}
    >
      {item.cover_url ? (
        <Image
          source={{ uri: coverUri(item.cover_url)! }}
          style={[styles.cover, { width: coverWidth, height: coverHeight }]}
          contentFit="cover"
        />
      ) : (
        <View style={[styles.cover, styles.coverFallback, { width: coverWidth, height: coverHeight }]}>
          <Text style={styles.fallbackEmoji}>📖</Text>
        </View>
      )}
    </Pressable>
  );

  const renderResult = ({ item }: { item: SearchResult }) => {
    const added = existingKeys.has(matchKey(item.title, item.author)) || addedKeys.has(item.key);
    return (
      <Pressable style={[styles.resultWrap, { width: resultWidth }]} onPress={() => addResult(item)}>
        <View>
          {item.cover_url ? (
            <Image
              source={{ uri: coverUri(item.cover_url)! }}
              style={[styles.resultCover, { width: resultWidth, height: resultHeight }]}
              contentFit="cover"
            />
          ) : (
            <View style={[styles.resultCover, styles.coverFallback, { width: resultWidth, height: resultHeight }]}>
              <Text style={styles.fallbackEmoji}>📖</Text>
            </View>
          )}
          {added && (
            <View style={styles.addedBadge}>
              <Text style={styles.addedBadgeText}>✓</Text>
            </View>
          )}
        </View>
        <Text style={styles.resultTitle} numberOfLines={2}>{item.title}</Text>
        {item.author ? <Text style={styles.resultYear} numberOfLines={1}>{item.author}</Text> : null}
        {item.publisher ? (
          <Text
            style={[styles.resultPublisher, isPenguinEdition(item.publisher) && styles.resultPublisherPenguin]}
            numberOfLines={1}
          >
            {item.publisher}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const renderCoverResult = ({ item }: { item: SearchResult }) => {
    const current = coverItem?.cover_url === item.cover_url;
    return (
      <Pressable style={[styles.resultWrap, { width: resultWidth }]} onPress={() => selectCover(item)}>
        <View>
          <Image
            source={{ uri: coverUri(item.cover_url)! }}
            style={[styles.resultCover, { width: resultWidth, height: resultHeight }]}
            contentFit="cover"
          />
          {current && (
            <View style={styles.addedBadge}>
              <Text style={styles.addedBadgeText}>✓</Text>
            </View>
          )}
        </View>
        {item.publisher ? (
          <Text
            style={[styles.resultPublisher, isPenguinEdition(item.publisher) && styles.resultPublisherPenguin]}
            numberOfLines={1}
          >
            {item.publisher}
          </Text>
        ) : null}
        {item.year ? <Text style={styles.resultYear} numberOfLines={1}>{item.year}</Text> : null}
      </Pressable>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>{title}</Text>
        <View style={styles.headerActions}>
          <Pressable
            onPress={openReorder}
            disabled={items.length < 2}
            style={({ pressed }) => [styles.reorderBtn, { opacity: pressed || items.length < 2 ? 0.4 : 1 }]}
          >
            <Text style={styles.reorderBtnText}>Reorder</Text>
          </Pressable>
          <Pressable
            onPress={openSearch}
            style={({ pressed }) => [styles.addBtn, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Text style={styles.addBtnText}>+ Add</Text>
          </Pressable>
        </View>
      </View>

      <FilterRow options={CATEGORIES} active={category} onSelect={setCategory} />

      {loading ? (
        <View style={styles.center}><ActivityIndicator color={C.accent} /></View>
      ) : items.length === 0 ? (
        <View style={styles.center}>
          <Text style={styles.emptyText}>Nothing here yet</Text>
          <Pressable
            onPress={openSearch}
            style={({ pressed }) => [styles.emptyBtn, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Text style={styles.emptyBtnText}>Search books</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          key={`grid-${grid.cols}`}
          numColumns={grid.cols}
          contentContainerStyle={[styles.grid, { padding: PADDING }]}
          columnWrapperStyle={{ gap: GAP }}
          showsVerticalScrollIndicator={false}
          {...edgeScroll}
        />
      )}

      <Modal
        visible={searchOpen}
        animationType="slide"
        transparent
        presentationStyle="overFullScreen"
        onRequestClose={() => setSearchOpen(false)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={[styles.modalCard, { maxHeight: height * 0.85 }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                Add to {title}: {CATEGORIES.find((c) => c.key === category)?.label}
              </Text>
              <Pressable onPress={() => setSearchOpen(false)} hitSlop={8}>
                <Text style={styles.doneText}>Done</Text>
              </Pressable>
            </View>
            <TextInput
              style={styles.modalInput}
              value={query}
              onChangeText={setQuery}
              placeholder="Search books"
              placeholderTextColor={C.muted}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              returnKeyType="search"
            />
            {searchError ? <Text style={styles.errorText}>{searchError}</Text> : null}
            {searching ? (
              <ActivityIndicator color={C.accent} style={styles.searchSpinner} />
            ) : (
              <FlatList
                style={styles.resultsList}
                data={results}
                keyExtractor={(item) => item.key}
                renderItem={renderResult}
                key={`results-${resultGrid.cols}`}
                numColumns={resultGrid.cols}
                columnWrapperStyle={{ gap: GAP }}
                contentContainerStyle={styles.resultsGrid}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                ListEmptyComponent={
                  query.trim() ? <Text style={styles.emptyText}>No results</Text> : null
                }
              />
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Book detail modal: shows every field; the pencil switches it to an edit form */}
      {/* Hidden (not closed) while a cover sheet is open, so the sheet isn't
          stacked under it; any unsaved edits are kept and it reappears after. */}
      <Modal
        visible={!!detailItem && !coverItem && !coverUrlItem}
        animationType="fade"
        transparent
        presentationStyle="overFullScreen"
        onRequestClose={draft ? cancelEdit : closeDetail}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.detailOverlay}
        >
          {detailItem?.cover_url && (
            <Image
              source={{ uri: coverUri(detailItem.cover_url, 'L')! }}
              style={[StyleSheet.absoluteFill, { opacity: 0.18 }]}
              contentFit="cover"
              blurRadius={25}
            />
          )}
          <LinearGradient
            colors={['rgba(8,8,8,0.1)', '#080808']}
            locations={[0, 0.5]}
            style={StyleSheet.absoluteFill}
          />
          <View style={styles.detailTopBar}>
            {draft ? (
              <>
                <Pressable style={styles.detailTextBtn} onPress={cancelEdit} hitSlop={8}>
                  <Text style={styles.detailTextBtnText}>Cancel</Text>
                </Pressable>
                <Pressable
                  style={[styles.detailTextBtn, styles.detailSaveBtn, editSaving && { opacity: 0.6 }]}
                  onPress={saveEdit}
                  disabled={editSaving}
                  hitSlop={8}
                  accessibilityLabel="Save changes"
                >
                  {editSaving ? (
                    <ActivityIndicator color="#fff" size="small" />
                  ) : (
                    <Text style={[styles.detailTextBtnText, styles.detailSaveBtnText]}>Save</Text>
                  )}
                </Pressable>
              </>
            ) : (
              <>
                <Pressable style={styles.detailIconBtn} onPress={startEdit} hitSlop={8} accessibilityLabel="Edit book">
                  <Text style={styles.detailIconText}>✎</Text>
                </Pressable>
                <Pressable style={styles.detailIconBtn} onPress={closeDetail} hitSlop={8} accessibilityLabel="Close">
                  <Text style={styles.detailCloseText}>✕</Text>
                </Pressable>
              </>
            )}
          </View>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={styles.detailContent}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {detailItem?.cover_url ? (
              <Image
                source={{ uri: coverUri(detailItem.cover_url, 'L')! }}
                style={[styles.detailCover, { width: coverDetailWidth, height: coverDetailWidth * 1.5 }]}
                contentFit="cover"
              />
            ) : (
              <View style={[styles.detailCover, styles.detailCoverFallback, { width: coverDetailWidth, height: coverDetailWidth * 1.5 }]}>
                <Text style={{ fontSize: 48 }}>📖</Text>
              </View>
            )}

            {detailItem && !draft && (
              <>
                <Text style={styles.detailTitle}>{detailItem.title}</Text>
                <Text style={styles.detailMetaText}>
                  {[detailItem.author, detailItem.year].filter(Boolean).join(' · ')}
                </Text>
                <View style={styles.detailFields}>
                  <DetailRow label="Author" value={detailItem.author || '—'} />
                  <DetailRow label="Year" value={detailItem.year || '—'} />
                  <DetailRow
                    label="Category"
                    value={CATEGORIES.find((c) => c.key === detailItem.category)?.label ?? '—'}
                  />
                  <DetailRow
                    label="Status"
                    value={STATUS_OPTIONS.find((o) => o.key === detailItem.status)?.label ?? '—'}
                  />
                  {detailItem.status === 'read' && (
                    <DetailRow label="Read" value={formatDate(detailItem.read_at) || '—'} />
                  )}
                  <DetailRow
                    label="9-Club"
                    value={
                      detailItem.nine_club
                        ? detailItem.nine_club_added_at
                          ? `Yes, since ${formatDate(detailItem.nine_club_added_at)}`
                          : 'Yes'
                        : 'No'
                    }
                  />
                </View>
              </>
            )}

            {detailItem && draft && (
              <View style={styles.editForm}>
                <View style={styles.editCoverBtns}>
                  <Pressable style={styles.editPillBtn} onPress={() => openCoverPicker(detailItem)}>
                    <Text style={styles.editPillBtnText}>Search covers</Text>
                  </Pressable>
                  <Pressable style={styles.editPillBtn} onPress={() => openCoverUrlEditor(detailItem)}>
                    <Text style={styles.editPillBtnText}>Cover URL</Text>
                  </Pressable>
                </View>

                <Text style={styles.editLabel}>Title</Text>
                <TextInput
                  style={styles.editInput}
                  value={draft.title}
                  onChangeText={(title) => updateDraft({ title })}
                  placeholder="Title"
                  placeholderTextColor="rgba(255,255,255,0.25)"
                />
                <Text style={styles.editLabel}>Author</Text>
                <TextInput
                  style={styles.editInput}
                  value={draft.author}
                  onChangeText={(author) => updateDraft({ author })}
                  placeholder="Author"
                  placeholderTextColor="rgba(255,255,255,0.25)"
                />
                <Text style={styles.editLabel}>Year</Text>
                <TextInput
                  style={styles.editInput}
                  value={draft.year}
                  onChangeText={(year) => updateDraft({ year })}
                  placeholder="e.g. 1965"
                  placeholderTextColor="rgba(255,255,255,0.25)"
                  keyboardType="number-pad"
                />

                <Text style={styles.editLabel}>Category</Text>
                <FilterRow
                  dark
                  options={CATEGORIES}
                  active={draft.category}
                  onSelect={(category) => updateDraft({ category })}
                  style={styles.editFilterRow}
                />

                <Text style={styles.editLabel}>Status</Text>
                <FilterRow
                  dark
                  options={STATUS_OPTIONS}
                  active={draft.status}
                  onSelect={(status) => updateDraft({ status })}
                  style={styles.editFilterRow}
                />

                {draft.status === 'read' && (
                  <>
                    <Text style={styles.editLabel}>Read on</Text>
                    <TextInput
                      style={styles.editInput}
                      value={draft.readDate}
                      onChangeText={(readDate) => updateDraft({ readDate })}
                      placeholder="YYYY-MM-DD (blank for today)"
                      placeholderTextColor="rgba(255,255,255,0.25)"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </>
                )}

                <View style={styles.editSwitchRow}>
                  <Text style={styles.editSwitchLabel}>In 9-Club</Text>
                  <Switch
                    value={draft.nineClub}
                    onValueChange={(nineClub) => updateDraft({ nineClub })}
                    trackColor={{ true: C.accent }}
                  />
                </View>

                {editError ? <Text style={styles.editErrorText}>{editError}</Text> : null}

                <Pressable
                  style={({ pressed }) => [styles.editRemoveBtn, pressed && { opacity: 0.7 }]}
                  onPress={removeDetailItem}
                >
                  <Text style={styles.editRemoveText}>
                    {confirmRemove ? 'Tap again to remove this book' : 'Remove book'}
                  </Text>
                </Pressable>
              </View>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={!!coverItem}
        animationType="slide"
        transparent
        presentationStyle="overFullScreen"
        onRequestClose={closeCoverPicker}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={[styles.modalCard, { maxHeight: height * 0.85 }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle} numberOfLines={1}>
                Change cover: {coverItem?.title}
              </Text>
              <Pressable onPress={closeCoverPicker} hitSlop={8}>
                <Text style={styles.doneText}>Done</Text>
              </Pressable>
            </View>
            <TextInput
              style={styles.modalInput}
              value={coverQuery}
              onChangeText={setCoverQuery}
              placeholder="Search covers"
              placeholderTextColor={C.muted}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
            {coverError ? <Text style={styles.errorText}>{coverError}</Text> : null}
            {coverSearching ? (
              <ActivityIndicator color={C.accent} style={styles.searchSpinner} />
            ) : (
              <FlatList
                style={styles.resultsList}
                data={coverResults}
                keyExtractor={(item) => item.key}
                renderItem={renderCoverResult}
                key={`results-${resultGrid.cols}`}
                numColumns={resultGrid.cols}
                columnWrapperStyle={{ gap: GAP }}
                contentContainerStyle={styles.resultsGrid}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                ListEmptyComponent={
                  coverQuery.trim() ? <Text style={styles.emptyText}>No covers found</Text> : null
                }
              />
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={!!coverUrlItem}
        animationType="fade"
        transparent
        presentationStyle="overFullScreen"
        onRequestClose={closeCoverUrlEditor}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle} numberOfLines={1}>
                Cover URL: {coverUrlItem?.title}
              </Text>
              <Pressable onPress={closeCoverUrlEditor} hitSlop={8}>
                <Text style={styles.doneText}>Cancel</Text>
              </Pressable>
            </View>
            <TextInput
              style={styles.modalInput}
              value={coverUrlInput}
              onChangeText={setCoverUrlInput}
              placeholder="https://…"
              placeholderTextColor={C.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              onSubmitEditing={saveCoverUrl}
              autoFocus
            />
            {coverUrlNormalized ? (
              <View style={styles.coverUrlPreviewRow}>
                <Image
                  source={{ uri: coverUrlNormalized }}
                  style={styles.coverUrlPreview}
                  contentFit="cover"
                  onLoad={() => setCoverUrlStatus('ok')}
                  onError={() => setCoverUrlStatus('error')}
                />
                <Text
                  style={[
                    styles.coverUrlHint,
                    coverUrlStatus === 'error' && !coverUrlSaveError && { color: C.danger },
                  ]}
                >
                  {coverUrlSaveError
                    ? ''
                    : coverUrlStatus === 'error'
                    ? "No preview for this link. If it's a page rather than the image itself, copy the image's own address (long-press the picture). Saving will still try it."
                    : coverUrlStatus === 'ok'
                      ? 'Preview. Saving keeps a copy, so it stays even if the original site removes it.'
                      : 'Loading preview…'}
                </Text>
              </View>
            ) : null}
            {coverUrlSaveError ? <Text style={styles.errorText}>{coverUrlSaveError}</Text> : null}
            <Pressable
              style={({ pressed }) => [
                styles.actionBtn,
                pressed && styles.actionBtnPressed,
                coverUrlSaving && { opacity: 0.5 },
              ]}
              onPress={saveCoverUrl}
              disabled={coverUrlSaving}
            >
              {coverUrlSaving ? (
                <ActivityIndicator color={C.accent} />
              ) : (
                <Text style={styles.actionBtnText}>{coverUrlNormalized ? 'Save' : 'Remove cover'}</Text>
              )}
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={reorderOpen} animationType="slide" transparent onRequestClose={closeReorder}>
        <SafeAreaProvider>
          <GestureHandlerRootView style={styles.reorderBackdrop}>
            <ReorderSheet>
              <View style={styles.reorderHeader}>
                <Text style={styles.reorderHeading}>Reorder</Text>
                <Pressable onPress={closeReorder} hitSlop={12}>
                  <Text style={styles.reorderDone}>Done</Text>
                </Pressable>
              </View>
              <DraggableFlatList
                data={items}
                keyExtractor={(item) => item.id}
                renderItem={renderReorderItem}
                onDragEnd={onReorderDragEnd}
                activationDistance={5}
                contentContainerStyle={styles.reorderList}
              />
            </ReorderSheet>
          </GestureHandlerRootView>
        </SafeAreaProvider>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: PADDING,
    paddingTop: 60,
    marginBottom: 12,
  },
  title: {
    fontSize: 17,
    fontWeight: '600',
    color: C.text,
    letterSpacing: -0.3,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  reorderBtn: {
    paddingHorizontal: 4,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reorderBtnText: { color: C.accent, fontSize: 13, fontWeight: '600' },
  addBtn: {
    backgroundColor: C.accent,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
    minWidth: 60,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addBtnText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  filterRow: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: PADDING,
    marginBottom: 12,
  },
  filterChip: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 14,
    backgroundColor: 'rgba(26,22,38,0.06)',
  },
  filterChipDark: {
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  filterChipActive: {
    backgroundColor: C.accent,
  },
  filterChipText: {
    fontSize: 13,
    fontWeight: '600',
    color: C.muted,
  },
  filterChipTextDark: {
    color: 'rgba(255,255,255,0.55)',
  },
  filterChipTextActive: {
    color: '#fff',
  },
  errorText: {
    fontSize: 12,
    color: C.danger,
    marginBottom: 8,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingHorizontal: 40 },
  emptyText: { fontSize: 14, color: C.muted, textAlign: 'center', lineHeight: 20 },
  emptyBtn: {
    backgroundColor: C.accent,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 20,
  },
  emptyBtnText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  grid: { paddingBottom: 64 },
  coverWrap: { marginBottom: GAP },
  cover: { borderRadius: 6, backgroundColor: 'rgba(26,22,38,0.08)' },
  coverFallback: { alignItems: 'center', justifyContent: 'center' },
  fallbackEmoji: { fontSize: 24 },
  // Search modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: MODAL_PADDING,
    gap: 14,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitle: { fontSize: 18, fontWeight: '700', color: C.text },
  doneText: { fontSize: 14, color: C.accent, fontWeight: '600' },
  modalInput: {
    fontSize: 16,
    color: C.text,
    borderBottomWidth: 1.5,
    borderBottomColor: C.accent,
    paddingVertical: 6,
    outlineStyle: 'none',
  } as any,
  coverUrlPreviewRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 14 },
  coverUrlPreview: { width: 60, height: 90, borderRadius: 4, backgroundColor: 'rgba(26,22,38,0.08)' },
  coverUrlHint: { flex: 1, fontSize: 12, color: C.muted, lineHeight: 17 },
  searchSpinner: { marginTop: 24, marginBottom: 24 },
  resultsList: { flexShrink: 1 },
  resultsGrid: { paddingTop: 8, paddingBottom: 12 },
  resultWrap: { marginBottom: 14 },
  resultCover: { borderRadius: 6, backgroundColor: 'rgba(26,22,38,0.08)' },
  resultTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: C.text,
    marginTop: 6,
    lineHeight: 15,
  },
  resultYear: { fontSize: 11, color: C.muted, marginTop: 2 },
  resultPublisher: { fontSize: 10, color: C.muted, marginTop: 2 },
  resultPublisherPenguin: { color: C.accent, fontWeight: '700' },
  addedBadge: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: C.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addedBadgeText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  // Detail modal
  detailOverlay: {
    flex: 1,
    backgroundColor: '#080808',
  },
  detailTopBar: {
    position: 'absolute',
    top: 56,
    right: 20,
    left: 20,
    zIndex: 10,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  detailIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(20,20,20,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailIconText: {
    color: 'rgba(255,255,255,0.75)',
    fontSize: 17,
    fontWeight: '600',
  },
  detailTextBtn: {
    height: 34,
    minWidth: 72,
    paddingHorizontal: 14,
    borderRadius: 17,
    backgroundColor: 'rgba(20,20,20,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailTextBtnText: {
    color: 'rgba(255,255,255,0.75)',
    fontSize: 14,
    fontWeight: '600',
  },
  detailSaveBtn: { backgroundColor: C.accent },
  detailSaveBtnText: { color: '#fff' },
  detailCloseText: {
    color: 'rgba(255,255,255,0.65)',
    fontSize: 14,
    fontWeight: '600',
  },
  detailContent: {
    paddingTop: 72,
    paddingHorizontal: 28,
    paddingBottom: 64,
    alignItems: 'center',
    // Keep the details readable on a wide (PC) screen.
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
  },
  detailCover: {
    borderRadius: 10,
    marginBottom: 22,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.7,
    shadowRadius: 24,
    elevation: 14,
  },
  detailCoverFallback: {
    backgroundColor: 'rgba(255,255,255,0.06)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#fff',
    textAlign: 'center',
    letterSpacing: -0.4,
    marginBottom: 8,
  },
  detailMetaText: {
    fontSize: 11,
    color: 'rgba(255,255,255,0.38)',
    fontWeight: '500',
    letterSpacing: 1.2,
    textTransform: 'uppercase',
    marginBottom: 24,
  },
  detailOverview: {
    fontSize: 14,
    color: 'rgba(255,255,255,0.6)',
    lineHeight: 22,
    textAlign: 'center',
    marginBottom: 28,
  },
  detailFields: {
    width: '100%',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.07)',
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.07)',
  },
  detailLabel: {
    fontSize: 10,
    color: 'rgba(255,255,255,0.3)',
    fontWeight: '600',
    letterSpacing: 1,
    textTransform: 'uppercase',
    flex: 1,
    paddingTop: 2,
  },
  detailValue: {
    fontSize: 14,
    color: 'rgba(255,255,255,0.82)',
    fontWeight: '500',
    flex: 2,
    textAlign: 'right',
    lineHeight: 20,
  },
  // Sheet buttons (cover URL sheet)
  actionBtn: { paddingVertical: 12, borderRadius: 10, alignItems: 'center' },
  actionBtnPressed: { backgroundColor: 'rgba(26,22,38,0.06)' },
  actionBtnText: { fontSize: 15, fontWeight: '600', color: C.text },
  // Detail edit form
  editForm: { width: '100%' },
  editCoverBtns: { flexDirection: 'row', justifyContent: 'center', gap: 10, marginBottom: 20 },
  editPillBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  editPillBtnText: { color: 'rgba(255,255,255,0.85)', fontSize: 13, fontWeight: '600' },
  editLabel: {
    fontSize: 10,
    color: 'rgba(255,255,255,0.35)',
    fontWeight: '600',
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginTop: 16,
    marginBottom: 6,
  },
  editInput: {
    fontSize: 16,
    color: '#fff',
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255,255,255,0.18)',
    paddingVertical: 6,
    outlineStyle: 'none',
  } as any,
  editFilterRow: {
    paddingHorizontal: 0,
    marginBottom: 0,
    flexWrap: 'wrap',
  },
  editSwitchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    marginTop: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.1)',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.1)',
  },
  editSwitchLabel: { fontSize: 15, fontWeight: '500', color: 'rgba(255,255,255,0.85)' },
  editErrorText: { fontSize: 13, color: '#F87171', marginTop: 14, textAlign: 'center' },
  editRemoveBtn: { marginTop: 28, paddingVertical: 12, alignItems: 'center' },
  editRemoveText: { fontSize: 15, fontWeight: '600', color: '#F87171' },
  // Reorder modal
  reorderBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'flex-end',
  },
  reorderSheet: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: '70%',
  },
  reorderHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(26,22,38,0.08)',
  },
  reorderHeading: {
    fontSize: 17,
    fontWeight: '700',
    color: C.text,
  },
  reorderDone: {
    fontSize: 15,
    fontWeight: '600',
    color: C.accent,
  },
  reorderList: {
    paddingHorizontal: 20,
    paddingTop: 8,
  },
  reorderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(26,22,38,0.08)',
  },
  reorderRowActive: {
    opacity: 0.85,
  },
  reorderThumb: {
    width: 32,
    height: 48,
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reorderTitle: {
    flex: 1,
    fontSize: 15,
    color: C.text,
    fontWeight: '500',
  },
  dragHandleText: {
    fontSize: 18,
    color: C.muted,
  },
});
