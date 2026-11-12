import { useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { dirname, homeDir } from '@tauri-apps/api/path';
import { toast } from 'react-toastify';
import i18n from 'i18next';
import { findImage } from '../utils/imageFlags';
import { findAlbum, selectionWith, useLibraryStore } from '../store/useLibraryStore';
import { canvasToolState, useEditorStore } from '../store/useEditorStore';
import { useUIStore } from '../store/useUIStore';
import { useProcessStore } from '../store/useProcessStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { confirmProjectLeave, enterLibrary, routeLibraryOpen, photoEditorImage } from '../store/videoIntegration';
import { Invokes } from '../types/invokes';
import { LibraryViewMode } from '../types/settings';
import { AlbumItem, ExifSortValues, ImageFile } from '../types/library';
import type { SelectedImage } from '../types/editor';
import { createCachedEditorPlaceholder, globalImageCache, type ImageCacheEntry } from '../utils/ImageLRUCache';
import { decodeImage } from '../utils/decodeImage';
import { flushPendingHistory, flushPendingSave, runEditorTransition } from '../services/editorPersistence';
import { invalidatePendingPreviewJobs } from '../utils/asyncNavigation';
import { clearLibrarySelection } from './useLibraryActions';
import { computeSortedLibrary } from './useSortedLibrary';
import { getImmichAlbumImages, isImmichAlbumId } from '../utils/immichApi';
import { isLibraryViewId, libraryViewFor } from '../store/useNavigatorStore';
import { addFolderToLibrary, loadFolderChildren, samePath } from '../utils/libraryOps';
import { clearThumbnailQueue, readSortValues } from '../utils/thumbnails';

export interface AppNavigationProps {
  refs: {
    transformWrapperRef: React.RefObject<any>;
    preloadedDataRef: React.RefObject<any>;
    cachedEditStateRef: React.RefObject<ImageCacheEntry | null>;
    selectedImagePathRef: React.RefObject<string | null>;
    latestRenderedJobIdRef: React.RefObject<number>;
    previewJobIdRef: React.RefObject<number>;
    currentResRef: React.RefObject<number>;
  };
}

let exifLoadGeneration = 0;
let imageSelectGeneration = 0;

const loadExifForImages = async (
  files: ImageFile[],
  sortKey: string,
  setLibrary: ReturnType<typeof useLibraryStore.getState>['setLibrary'],
) => {
  const exifSortKeys = ['date_taken', 'iso', 'shutter_speed', 'aperture', 'focal_length'];
  const isExifSortActive = exifSortKeys.includes(sortKey);
  const generation = ++exifLoadGeneration;

  const { exifByPath: previousExif, exifSortValues: previousSortValues } = useLibraryStore.getState();
  const knownExif: Record<string, Record<string, string>> = {};
  const knownSortValues: Record<string, ExifSortValues> = {};
  for (const file of files) {
    const exif = previousExif[file.path] || file.exif;
    if (exif) knownExif[file.path] = exif;
    const sortValues = previousSortValues[file.path];
    if (sortValues) knownSortValues[file.path] = sortValues;
  }

  if (isExifSortActive) {
    Object.assign(
      knownSortValues,
      await readSortValues(files.map((f) => f.path).filter((path) => !knownSortValues[path])),
    );
    if (generation !== exifLoadGeneration) return;
  }
  const listed = new Set(files.map((file) => file.path));
  const editing = useEditorStore.getState().selectedImage?.path;
  if (editing) listed.add(editing);
  const keep = (path: string | null) => (path && listed.has(path) ? path : null);
  setLibrary((state) => {
    const selected = state.multiSelectedPaths.filter((path) => listed.has(path));
    return {
      imageList: files,
      exifByPath: knownExif,
      exifSortValues: knownSortValues,
      multiSelectedPaths: selected.length === state.multiSelectedPaths.length ? state.multiSelectedPaths : selected,
      libraryActivePath: keep(state.libraryActivePath),
      selectionAnchorPath: keep(state.selectionAnchorPath),
    };
  });
};

export function useAppNavigation({ refs }: AppNavigationProps) {
  const {
    transformWrapperRef,
    preloadedDataRef,
    cachedEditStateRef,
    selectedImagePathRef,
    latestRenderedJobIdRef,
    previewJobIdRef,
    currentResRef,
  } = refs;

  const folderRequestRef = useRef(0);

  const goHome = useCallback(() => {
    ++folderRequestRef.current;
    enterLibrary();
    useLibraryStore.getState().setLibrary({
      rootPaths: [],
      currentFolderPath: null,
      activeAlbumId: null,
      imageList: [],
      imageRatings: {},
      folderTrees: [],
      multiSelectedPaths: [],
      libraryActivePath: null,
      expandedFolders: new Set(),
    });
    useUIStore.getState().setUI({ isLibraryExportPanelVisible: false });
  }, []);

  const handleGoHome = useCallback(() => {
    void confirmProjectLeave().then((confirmed) => {
      if (confirmed) goHome();
    });
  }, [goHome]);

  const resetEditorView = useCallback(() => {
    transformWrapperRef.current?.resetTransform(0);
    useEditorStore.getState().setEditor({
      zoom: 1,
      showOriginal: false,
      previewOverride: null,
    });
  }, [refs]);

  const backToLibrary = useCallback(() => {
    const projectPath = enterLibrary();
    const { selectedImage } = useEditorStore.getState();
    const { setLibrary } = useLibraryStore.getState();
    const { setUI } = useUIStore.getState();

    if (!projectPath && selectedImage?.path && cachedEditStateRef.current?.selectedImage.path === selectedImage.path) {
      globalImageCache.set(selectedImage.path, cachedEditStateRef.current);
    }
    resetEditorView();

    // The session stays open in the library, so its queued save is only started early here.
    if (selectedImage?.path) {
      flushPendingSave(selectedImage.path).catch((err) => toast.error(`Failed to save changes: ${err}`));
    }
    flushPendingHistory();

    const lastActivePath = projectPath ?? selectedImage?.path ?? null;
    const isStillVisible =
      lastActivePath !== null &&
      computeSortedLibrary(useLibraryStore.getState(), useSettingsStore.getState()).some(
        (img) => img.path === lastActivePath,
      );

    if (isStillVisible) {
      setLibrary({ libraryActivePath: lastActivePath });
    } else if (!projectPath) {
      clearLibrarySelection();
    }
    setUI({ activeView: 'library', slideDirection: 1 });
  }, [refs, resetEditorView]);

  const handleOpenCommunity = useCallback(() => {
    if (useUIStore.getState().activeView === 'editor') resetEditorView();
    useUIStore.getState().setUI({ activeView: 'community' });
  }, [resetEditorView]);

  const handleBackToLibrary = useCallback(() => {
    void confirmProjectLeave().then((confirmed) => {
      if (confirmed) backToLibrary();
    });
  }, [backToLibrary]);

  const handleImageSelect = useCallback(
    async (path: string, openInEditor: boolean = true): Promise<boolean> => {
      if (openInEditor && findImage(useLibraryStore.getState().imageList, path)?.is_offline) {
        toast.info(i18n.t('library.navigator.fileOffline'));
        return false;
      }
      if (routeLibraryOpen(path, openInEditor)) return false;
      const generation = ++imageSelectGeneration;
      const isCurrentSelection = () => generation === imageSelectGeneration;
      const { selectedImage } = useEditorStore.getState();
      const { setUI } = useUIStore.getState();
      const wasEditorVisible = useUIStore.getState().activeView === 'editor';

      if (openInEditor) {
        setUI({ activeView: 'editor' });
      }

      if (selectedImage?.path === path) return true;

      const cachedThumb = useProcessStore.getState().thumbnails[path];
      const cachedMedium = useProcessStore.getState().mediumThumbnails[path] || cachedThumb;

      // A read-only peek: the entry is only taken once the switch commits.
      const peekedEntry = globalImageCache.get(path);
      const isFrontendCached = Boolean(peekedEntry);
      const canKeepWgpuLive =
        useSettingsStore.getState().appSettings?.useWgpuRenderer !== false &&
        wasEditorVisible &&
        useEditorStore.getState().wgpuPhase === 'live';
      const isCachedInBackend = canKeepWgpuLive
        ? await invoke<boolean>('is_image_cached', { path }).catch(() => false)
        : false;

      if (!isCurrentSelection()) return false;

      const keepWgpuLive = canKeepWgpuLive && isCachedInBackend && useEditorStore.getState().wgpuPhase === 'live';

      if (!keepWgpuLive) {
        await decodeImage((isFrontendCached && peekedEntry?.finalPreviewUrl) || cachedMedium);
        if (!isCurrentSelection()) return false;
      }

      // The outgoing image's saves land before its session is replaced; if they fail it stays open.
      let didSelect = false;
      try {
        flushPendingHistory();
        await runEditorTransition(
          useEditorStore.getState().selectedImage?.path,
          () => {
            const {
              selectedImage: outgoing,
              finalPreviewUrl: previousFinalPreviewUrl,
              uncroppedAdjustedPreviewUrl: previousUncroppedPreviewUrl,
              setEditor,
            } = useEditorStore.getState();
            const { setLibrary } = useLibraryStore.getState();
            useEditorStore.getState().stashHistory();

            // A cache hit is only a provisional placeholder: the metadata-first loader still runs, and the
            // image becomes ready once load_metadata and load_image agree on the effective baseline.
            const outgoingEntry = cachedEditStateRef.current;
            const cached = globalImageCache.takeForNavigation(
              path,
              outgoing?.path && outgoingEntry?.selectedImage.path === outgoing.path
                ? { key: outgoing.path, entry: outgoingEntry }
                : undefined,
            );
            const imageFile = useLibraryStore.getState().imageList.find((img) => img.path === path);
            const provisionalImage: SelectedImage = cached
              ? {
                  ...cached.selectedImage,
                  isReady: false,
                  sourceKind: null,
                  thumbnailUrl: cachedMedium || cached.selectedImage.thumbnailUrl,
                }
              : {
                  exif: null,
                  group_id: imageFile?.group_id ?? null,
                  height: 0,
                  isRaw: false,
                  isReady: false,
                  metadata: null,
                  path,
                  sourceKind: null,
                  thumbnailUrl: cachedMedium,
                  width: 0,
                };

            selectedImagePathRef.current = path;

            invalidatePendingPreviewJobs(previewJobIdRef, latestRenderedJobIdRef);
            currentResRef.current = 0;

            useEditorStore.getState().beginImageSelection(provisionalImage, cached?.effectiveAdjustments);
            setEditor((state) => {
              if (state.interactivePatch?.url) URL.revokeObjectURL(state.interactivePatch.url);
              return {
                ...(keepWgpuLive ? {} : { wgpuPhase: 'hidden' as const }),
                ...(cached
                  ? createCachedEditorPlaceholder(cached)
                  : {
                      originalSize: { width: 0, height: 0 },
                      histogram: null,
                      waveform: null,
                      finalPreviewUrl: null,
                      uncroppedAdjustedPreviewUrl: null,
                    }),
                interactivePatch: null,
                showOriginal: false,
                activeMaskId: null,
                activeMaskContainerId: null,
                activeAiPatchContainerId: null,
                activeAiSubMaskId: null,
                ...canvasToolState(),
                activeRelightLightId: null,
                previewOverride: null,
              };
            });
            if (previousFinalPreviewUrl !== cached?.finalPreviewUrl) {
              globalImageCache.revokeWhenUnprotected(previousFinalPreviewUrl);
            }
            if (previousUncroppedPreviewUrl !== cached?.uncroppedPreviewUrl) {
              globalImageCache.revokeWhenUnprotected(previousUncroppedPreviewUrl);
            }

            setLibrary({
              multiSelectedPaths: selectionWith(path),
              libraryActivePath: path,
              selectionAnchorPath: path,
              isViewLoading: !cached,
            });
            setUI({
              isLibraryExportPanelVisible: false,
              compactEditorPanelHeightOverride: null,
            });
            didSelect = true;
          },
          isCurrentSelection,
        );
      } catch (error) {
        if (isCurrentSelection()) toast.error(`Failed to save changes: ${error}`);
        return false;
      }

      return didSelect;
    },
    [refs],
  );

  const handleSelectSubfolder = useCallback(
    async (
      path: string | null,
      isNewRoot = false,
      preloadedImages?: ImageFile[],
      expandParents = true,
      preserveEditor = false,
      skipHistory = false,
    ) => {
      if (!preserveEditor && !(await confirmProjectLeave())) return;
      const requestId = ++folderRequestRef.current;
      const isCurrentRequest = () =>
        folderRequestRef.current === requestId && useLibraryStore.getState().currentFolderPath === path;
      const { appSettings, handleSettingsChange } = useSettingsStore.getState();
      const { pinnedFolders } = appSettings || { pinnedFolders: [] };
      const { setLibrary, sortCriteria, navHistory, navIndex } = useLibraryStore.getState();
      const { setUI } = useUIStore.getState();
      const selectedImage = photoEditorImage();
      const libraryViewMode = appSettings?.libraryViewMode;

      // Leaving the folder closes the editor session only after its saves land; a failed save keeps it open.
      if (!preserveEditor && selectedImage) {
        const generation = ++imageSelectGeneration;
        let didClear = false;
        try {
          flushPendingHistory();
          await runEditorTransition(
            selectedImage.path,
            () => {
              const { finalPreviewUrl, uncroppedAdjustedPreviewUrl, clearEditorSession } = useEditorStore.getState();
              selectedImagePathRef.current = null;
              useEditorStore.getState().stashHistory();
              clearEditorSession();
              globalImageCache.revokeWhenUnprotected(finalPreviewUrl);
              globalImageCache.revokeWhenUnprotected(uncroppedAdjustedPreviewUrl);
              didClear = true;
            },
            () => generation === imageSelectGeneration,
          );
        } catch (error) {
          toast.error(`Failed to save changes: ${error}`);
          return;
        }
        // A newer image selection made while the save drained wins over this folder change.
        if (!didClear) return;
      }

      if (!skipHistory && path) {
        useLibraryStore.getState().pushNavHistory({ type: 'folder', path });
      }

      if (!preserveEditor) {
        enterLibrary();
        clearThumbnailQueue();
        setLibrary({
          isViewLoading: true,
          activeAlbumId: null,
          libraryScrollTop: skipHistory ? (navHistory[navIndex].scrollTop ?? 0) : 0,
        });
        globalImageCache.clear();
        if (useUIStore.getState().activeView === 'editor') resetEditorView();
        setUI({ activeView: 'library' });
      } else {
        setLibrary({ isViewLoading: true, activeAlbumId: null });
      }

      try {
        const { rootPaths, expandedFolders: currentExpandedFolders } = useLibraryStore.getState();
        let newExpandedFolders = new Set(currentExpandedFolders);

        if (isNewRoot && path) {
          newExpandedFolders = new Set([path]);
          if (appSettings) {
            handleSettingsChange({ ...appSettings, lastRootPath: path } as any);
          }
        } else if (path && expandParents) {
          const allRoots = [...(rootPaths || []), ...(pinnedFolders || [])].filter(Boolean) as string[];
          const isInsideRoot = (r: string) =>
            path === r || (path.startsWith(r) && (/[\\/]$/.test(r) || ['/', '\\'].includes(path[r.length])));
          const relevantRoot = allRoots
            .filter(isInsideRoot)
            .reduce<string | undefined>((best, r) => (!best || r.length > best.length ? r : best), undefined);

          if (relevantRoot) {
            const separator = path.includes('/') ? '/' : '\\';
            const parentSeparatorIndex = path.lastIndexOf(separator);

            if (parentSeparatorIndex > -1 && path.length > relevantRoot.length) {
              let current = path.substring(0, parentSeparatorIndex);
              while (current && current.length >= relevantRoot.length) {
                newExpandedFolders.add(current);
                const nextParentIndex = current.lastIndexOf(separator);
                if (nextParentIndex === -1 || current === relevantRoot) break;
                current = current.substring(0, nextParentIndex);
              }
            }
            newExpandedFolders.add(relevantRoot);
          }
        }

        setLibrary({
          currentFolderPath: path,
          expandedFolders: newExpandedFolders,
          ...(preserveEditor ? {} : { imageList: [], multiSelectedPaths: [], libraryActivePath: null }),
        });

        const outermostOpened = isNewRoot
          ? null
          : [...newExpandedFolders]
              .filter((folder) => !currentExpandedFolders.has(folder))
              .reduce<string | null>((best, folder) => (!best || folder.length < best.length ? folder : best), null);
        if (outermostOpened) loadFolderChildren(outermostOpened).catch(console.error);

        const command =
          libraryViewMode === LibraryViewMode.Recursive ? Invokes.ListImagesRecursive : Invokes.ListImagesInDir;

        let files: ImageFile[];
        if (preloadedImages) {
          files = preloadedImages;
        } else {
          files = await invoke(command, { path });
          if (!isCurrentRequest()) return;
        }

        const initialRatings: Record<string, number> = {};
        files.forEach((f) => {
          if (f.rating) initialRatings[f.path] = f.rating;
        });
        setLibrary({ imageRatings: initialRatings });

        await loadExifForImages(files, sortCriteria.key, setLibrary);
      } catch (err) {
        if (!isCurrentRequest()) return;
        console.error('Failed to load folder contents:', err);
        toast.error('Failed to load images from the selected folder.');
      } finally {
        if (isCurrentRequest()) {
          useLibraryStore.getState().setLibrary({ isViewLoading: false });
        }
      }
    },
    [refs, resetEditorView],
  );

  const handleSelectAlbum = useCallback(
    async (albumId: string, albumName: string, imagePaths: string[], preserveEditor = false, skipHistory = false) => {
      if (!preserveEditor && !(await confirmProjectLeave())) return;
      const requestId = ++folderRequestRef.current;
      const { setLibrary, sortCriteria, navHistory, navIndex } = useLibraryStore.getState();
      const { setUI } = useUIStore.getState();

      if (!skipHistory) {
        useLibraryStore.getState().pushNavHistory({ type: 'album', path: albumId, albumName, images: imagePaths });
      }

      if (!preserveEditor) {
        enterLibrary();
        clearThumbnailQueue();
        setLibrary({ libraryScrollTop: skipHistory ? (navHistory[navIndex].scrollTop ?? 0) : 0, imageList: [] });
        globalImageCache.clear();
        if (useUIStore.getState().activeView === 'editor') resetEditorView();
        setUI({ activeView: 'library' });
      }

      const albumFolderPath = `Album: ${albumName}`;
      const isCurrentAlbum = () => {
        const { currentFolderPath, activeAlbumId } = useLibraryStore.getState();
        return (
          folderRequestRef.current === requestId && currentFolderPath === albumFolderPath && activeAlbumId === albumId
        );
      };

      setLibrary({
        isViewLoading: true,
        currentFolderPath: albumFolderPath,
        activeAlbumId: albumId,
      });

      try {
        const view = libraryViewFor(albumId);
        const files: ImageFile[] = isImmichAlbumId(albumId)
          ? await getImmichAlbumImages(albumId)
          : view
            ? await invoke(Invokes.LibraryList, { view })
            : await invoke(Invokes.GetAlbumImages, { paths: imagePaths });
        if (!isCurrentAlbum()) return true;

        const initialRatings: Record<string, number> = {};
        files.forEach((f) => {
          if (f.rating) initialRatings[f.path] = f.rating;
        });

        setLibrary({
          imageRatings: initialRatings,
          ...(preserveEditor ? {} : { multiSelectedPaths: [], libraryActivePath: null }),
        });

        await loadExifForImages(files, sortCriteria.key, setLibrary);
        return true;
      } catch (err) {
        console.error('Failed to load album images:', err);
        toast.error(`Failed to load album: ${err}`);
        return false;
      } finally {
        if (isCurrentAlbum()) {
          setLibrary({ isViewLoading: false });
        }
      }
    },
    [resetEditorView],
  );

  const revisit = useCallback(
    (targetIndex: number) => {
      const { navHistory, albumTree, moveNavHistory } = useLibraryStore.getState();
      const target = navHistory[targetIndex];
      if (!target) return;
      moveNavHistory(targetIndex);

      if (target.type === 'folder') {
        handleSelectSubfolder(target.path, false, undefined, true, false, true);
      } else {
        const album = findAlbum(albumTree, target.path);
        handleSelectAlbum(target.path, album?.name ?? target.albumName!, album?.images ?? target.images!, false, true);
      }
    },
    [handleSelectSubfolder, handleSelectAlbum],
  );

  const handleNavBack = useCallback(async () => revisit(useLibraryStore.getState().navIndex - 1), [revisit]);

  const handleNavForward = useCallback(async () => revisit(useLibraryStore.getState().navIndex + 1), [revisit]);

  const handleOpenContainingFolder = useCallback(
    async (filePath: string) => {
      const folderPath = await dirname(filePath);
      if (!folderPath || useLibraryStore.getState().currentFolderPath === folderPath) return;
      await handleSelectSubfolder(folderPath, false, undefined, true, true);
    },
    [handleSelectSubfolder],
  );

  const handleOpenFolder = useCallback(async () => {
    const isAndroid = useSettingsStore.getState().osPlatform === 'android';

    try {
      let selectedPath = '';
      if (isAndroid) {
        selectedPath = await invoke<string>(Invokes.GetOrCreateInternalLibraryRoot);
      } else {
        const selected = await open({ directory: true, multiple: false, defaultPath: await homeDir() });
        if (typeof selected === 'string') {
          selectedPath = selected;
        }
      }

      if (selectedPath) {
        if (!(await addFolderToLibrary(selectedPath, false))) return;
        const { appSettings, handleSettingsChange } = useSettingsStore.getState();
        const { rootPaths, folderTrees, setLibrary } = useLibraryStore.getState();
        const isRoot = rootPaths.some((path) => samePath(path, selectedPath));
        if (!isRoot || !folderTrees.some((tree) => samePath(tree.path, selectedPath))) {
          if (!isRoot) {
            const newRootPaths = [...rootPaths, selectedPath];
            setLibrary({ rootPaths: newRootPaths });
            if (appSettings) void handleSettingsChange({ ...appSettings, rootFolders: newRootPaths });
          }

          setLibrary({ isTreeLoading: true });
          try {
            const newTree = await invoke(Invokes.GetFolderTree, {
              path: selectedPath,
              expandedFolders: [selectedPath],
              showImageCounts:
                appSettings?.enableFolderImageCounts || appSettings?.folderTreeSort?.key === 'imageCount',
            });
            setLibrary((state) => ({
              folderTrees: [...state.folderTrees.filter((tree) => !samePath(tree.path, selectedPath)), newTree],
            }));
          } catch (e) {
            toast.error(`Failed to load folder tree: ${e}`);
          } finally {
            setLibrary({ isTreeLoading: false });
          }
        }
        await handleSelectSubfolder(selectedPath, true);
      }
    } catch (err) {
      console.error(isAndroid ? 'Failed to open Android library root:' : 'Failed to open directory dialog:', err);
      toast.error(isAndroid ? 'Failed to open library.' : 'Failed to open folder selection dialog.');
    }
  }, [handleSelectSubfolder]);

  const handleContinueSession = () => {
    const restore = async () => {
      const { appSettings } = useSettingsStore.getState();
      const { setLibrary } = useLibraryStore.getState();

      const rootFolders = appSettings?.rootFolders?.length
        ? appSettings.rootFolders
        : appSettings?.lastRootPath
          ? [appSettings.lastRootPath]
          : [];

      if (rootFolders.length === 0) return;

      const folderState = appSettings?.lastFolderState;
      const pathToSelect = folderState?.currentFolderPath || rootFolders[0];

      setLibrary({ rootPaths: rootFolders });

      if (folderState?.expandedFolders) {
        const newExpandedFolders = new Set<string>(folderState.expandedFolders);
        setLibrary({ expandedFolders: newExpandedFolders });
      } else {
        setLibrary({ expandedFolders: new Set(rootFolders) });
      }

      setLibrary({ isTreeLoading: true });
      try {
        let treesData;
        if (preloadedDataRef.current?.rootPaths?.join() === rootFolders.join() && preloadedDataRef.current.trees) {
          treesData = await preloadedDataRef.current.trees;
          preloadedDataRef.current.trees = undefined;
        } else {
          const expandedArr = folderState?.expandedFolders
            ? Array.from(new Set(folderState.expandedFolders))
            : rootFolders;
          treesData = await invoke(Invokes.GetPinnedFolderTrees, {
            paths: rootFolders,
            expandedFolders: expandedArr,
            showImageCounts: appSettings?.enableFolderImageCounts || appSettings?.folderTreeSort?.key === 'imageCount',
          });
        }
        setLibrary({ folderTrees: treesData });
      } catch (err) {
        console.error('Failed to restore folder trees:', err);
      } finally {
        setLibrary({ isTreeLoading: false });
      }

      let preloadedImages: ImageFile[] | undefined = undefined;
      if (preloadedDataRef.current?.currentPath === pathToSelect && preloadedDataRef.current.images) {
        try {
          preloadedImages = await preloadedDataRef.current.images;
          preloadedDataRef.current.images = undefined;
        } catch (e) {
          console.error('Failed to retrieve preloaded images', e);
        }
      }

      if (pathToSelect && pathToSelect.startsWith('Album: ')) {
        const activeAlbumId = folderState?.activeAlbumId;
        if (activeAlbumId) {
          try {
            const albumTree = await invoke<Array<AlbumItem>>(Invokes.GetAlbums);
            setLibrary({ albumTree });

            const album = findAlbum(albumTree, activeAlbumId);
            if (album) {
              await handleSelectAlbum(album.id, album.name, album.images);
            } else if (
              !(isImmichAlbumId(activeAlbumId) || isLibraryViewId(activeAlbumId)) ||
              !(await handleSelectAlbum(activeAlbumId, pathToSelect.slice('Album: '.length), []))
            ) {
              await handleSelectSubfolder(rootFolders[0], false, undefined, false);
            }
          } catch (e) {
            console.error('Failed to restore album session:', e);
            await handleSelectSubfolder(rootFolders[0], false, undefined, false);
          }
        } else {
          await handleSelectSubfolder(rootFolders[0], false, undefined, false);
        }
      } else {
        await handleSelectSubfolder(pathToSelect, false, preloadedImages, false);
      }
    };

    restore().catch((err) => {
      console.error('Failed to restore session:', err);
      toast.error('Failed to restore session. A folder may have been moved or deleted.');
      handleGoHome();
      useLibraryStore.getState().setLibrary({ isTreeLoading: false });
    });
  };

  return {
    handleGoHome,
    handleBackToLibrary,
    handleOpenCommunity,
    handleImageSelect,
    handleSelectSubfolder,
    handleSelectAlbum,
    handleOpenFolder,
    handleOpenContainingFolder,
    handleNavBack,
    handleNavForward,
    handleContinueSession,
  };
}
