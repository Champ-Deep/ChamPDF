import { categories } from './config/tools.js';
import { rankTools } from './utils/tool-search.js';
import { dom, switchView, hideAlert } from './ui.js';
import { ShortcutsManager } from './logic/shortcuts.js';
import { createIcons, icons } from 'lucide';
import '@phosphor-icons/web/regular';
import * as pdfjsLib from 'pdfjs-dist';
import '../css/styles.css';
import { formatShortcutDisplay, formatStars } from './utils/helpers.js';
import { APP_VERSION } from '../version.js';
import {
  initI18n,
  applyTranslations,
  rewriteLinks,
  injectLanguageSwitcher,
  createLanguageSwitcher,
  t,
} from './i18n/index.js';
import { startBackgroundPreload } from './utils/wasm-preloader.js';
import { initSignatureLibraryModal } from './utils/signature-library-init.js';
import { initAuthModal, onProfileChange } from './components/auth-modal.js';
import { clerkEnabled, initClerkAuth } from './components/clerk-auth.js';
import { getCurrentProfile } from './utils/profile-manager.js';
import { initWorkbench } from './utils/workbench.js';
import {
  initToolCardsAnimation,
  initScrollReveals,
  initScrollToTopButton,
  updateActiveCategory as updateActiveCategoryAnimated,
} from './animations/homepage-animations.js';
import { initAllMicroInteractions } from './animations/micro-interactions.js';
import {
  init3DCardFlip,
  initMagneticCursor,
  initRippleEffect,
  initParallaxEffect,
} from './animations/advanced-effects.js';

const init = async () => {
  await initI18n();
  injectLanguageSwitcher();
  applyTranslations();

  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url
  ).toString();

  // Hide shortcuts buttons on mobile devices (Android/iOS)
  // exclude iPad -> users can connect keyboard and use shortcuts
  const isMobile = /Android|iPhone|iPod/i.test(navigator.userAgent);
  const keyboardShortcutBtn = document.getElementById('shortcut');
  const shortcutSettingsBtn = document.getElementById('open-shortcuts-btn');

  if (isMobile) {
    if (keyboardShortcutBtn) keyboardShortcutBtn.style.display = 'none';
    if (shortcutSettingsBtn) shortcutSettingsBtn.style.display = 'none';
  } else {
    if (keyboardShortcutBtn) {
      keyboardShortcutBtn.textContent = navigator.userAgent
        .toUpperCase()
        .includes('MAC')
        ? '⌘ + K'
        : 'Ctrl + K';
    }
  }

  const categoryTranslationKeys: Record<string, string> = {
    'PDF Essentials': 'tools:categories.pdfEssentials',
    'Image & Media Tools': 'tools:categories.imageMedia',
    'Organize & Manage': 'tools:categories.organizeManage',
    'Security & Privacy': 'tools:categories.securityPrivacy',
    'Document Converters': 'tools:categories.documentConverters',
    'Optimize & Repair': 'tools:categories.optimizeRepair',
    'Image to PDF Converters': 'tools:categories.imageToPdfConverters',
    'Office to PDF Converters': 'tools:categories.officeToPdfConverters',
    'Forms & Data': 'tools:categories.formsData',
  };

  const toolTranslationKeys: Record<string, string> = {
    'PDF Multi Tool': 'tools:pdfMultiTool',
    'Merge PDF': 'tools:mergePdf',
    'Split PDF': 'tools:splitPdf',
    'Compress PDF': 'tools:compressPdf',
    'PDF Editor': 'tools:pdfEditor',
    'OCR PDF': 'tools:ocrPdf',
    'Remove Background': 'tools:removeBg',
    'Video Logo Remover': 'tools:videoRebrander',
    'Image Watermark Remover': 'tools:imageWatermarkRemover',
    'PDF Watermark Remover': 'tools:removeWatermark',
    'Images to PDF': 'tools:imageToPdf',
    'PDF to JPG': 'tools:pdfToJpg',
    'PDF to PNG': 'tools:pdfToPng',
    'Extract Images': 'tools:extractImages',
    'Organize PDF': 'tools:duplicateOrganize',
    'Crop PDF': 'tools:cropPdf',
    'Rotate PDF': 'tools:rotatePdf',
    'Delete Pages': 'tools:deletePages',
    'Page Numbers': 'tools:pageNumbers',
    'Add Watermark': 'tools:addWatermark',
    'Header & Footer': 'tools:headerFooter',
    'Sign PDF': 'tools:signPdf',
    'Encrypt PDF': 'tools:encryptPdf',
    'Decrypt PDF': 'tools:decryptPdf',
    'Sanitize PDF': 'tools:sanitizePdf',
    'Remove Metadata': 'tools:removeMetadata',
    'Digital Signature': 'tools:digitalSignPdf',
    'Word to PDF': 'tools:wordToPdf',
    'Excel to PDF': 'tools:excelToPdf',
    'PowerPoint to PDF': 'tools:powerpointToPdf',
    'PDF to Word': 'tools:pdfToDocx',
    'PDF to PowerPoint': 'tools:pdfToPptx',
    'Markdown to PDF': 'tools:markdownToPdf',
    'Text to PDF': 'tools:textToPdf',
    'PDF to Text': 'tools:pdfToText',
    'Repair PDF': 'tools:repairPdf',
    'Linearize PDF': 'tools:linearizePdf',
    'Deskew PDF': 'tools:deskewPdf',
    'Font to Outline': 'tools:fontToOutline',
    'PDF Booklet': 'tools:pdfBooklet',
    'N-Up PDF': 'tools:nUpPdf',
  };

  // Homepage-only tool grid rendering (not used on individual tool pages)
  if (dom.toolGrid) {
    dom.toolGrid.textContent = '';

    // Create category navigation
    const categoryNav = document.getElementById('category-nav');
    if (categoryNav) {
      const navContainer = categoryNav.querySelector('div');
      if (navContainer) {
        navContainer.innerHTML = '';

        // Add "All Tools" button
        const allBtn = document.createElement('button');
        allBtn.className =
          'px-4 py-2 rounded-lg bg-orange-600 text-white text-sm font-medium whitespace-nowrap transition-colors';
        allBtn.textContent = 'All Tools';
        allBtn.onclick = () => {
          window.scrollTo({ top: 0, behavior: 'smooth' });
          updateActiveCategory('all');
        };
        navContainer.appendChild(allBtn);

        categories.forEach((category) => {
          const categoryId = category.name.toLowerCase().replace(/\s+/g, '-');
          const btn = document.createElement('button');
          btn.className =
            'px-4 py-2 rounded-lg bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm font-medium whitespace-nowrap transition-colors';
          const categoryKey = categoryTranslationKeys[category.name];
          btn.textContent = categoryKey ? t(categoryKey) : category.name;
          btn.onclick = () => {
            const element = document.getElementById(categoryId);
            if (element) {
              const offset = 120; // Account for sticky header
              const elementPosition =
                element.getBoundingClientRect().top + window.pageYOffset;
              window.scrollTo({
                top: elementPosition - offset,
                behavior: 'smooth',
              });
              updateActiveCategory(categoryId);
            }
          };
          navContainer.appendChild(btn);
        });
      }
    }

    categories.forEach((category) => {
      const categoryId = category.name.toLowerCase().replace(/\s+/g, '-');
      const categoryGroup = document.createElement('div');
      categoryGroup.className = 'category-group col-span-full';
      categoryGroup.id = categoryId;

      const title = document.createElement('h2');
      title.className =
        'text-xl font-bold text-orange-400 mb-4 mt-8 first:mt-0 text-white';
      const categoryKey = categoryTranslationKeys[category.name];
      title.textContent = categoryKey ? t(categoryKey) : category.name;

      const toolsContainer = document.createElement('div');
      toolsContainer.className =
        'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6';

      category.tools.forEach((tool) => {
        let toolCard: HTMLDivElement | HTMLAnchorElement;

        if (tool.href) {
          toolCard = document.createElement('a');
          toolCard.href = tool.href;
          toolCard.className =
            'tool-card block bg-gray-800 rounded-xl p-4 cursor-pointer flex flex-col items-center justify-center text-center no-underline hover:shadow-lg transition duration-200';
        } else {
          toolCard = document.createElement('div');
          toolCard.className =
            'tool-card bg-gray-800 rounded-xl p-4 cursor-pointer flex flex-col items-center justify-center text-center hover:shadow-lg transition duration-200';
          toolCard.dataset.toolId = getToolId(tool);
        }

        if (tool.keywords && tool.keywords.length > 0) {
          toolCard.dataset.keywords = tool.keywords.join(',').toLowerCase();
        }
        toolCard.dataset.searchName = tool.name;
        toolCard.dataset.searchSubtitle = tool.subtitle;
        if (tool.searchBoost)
          toolCard.dataset.searchBoost = String(tool.searchBoost);
        if (tool.searchHidden) toolCard.dataset.searchHidden = 'true';

        const icon = document.createElement('i');
        icon.className = 'w-10 h-10 mb-3 text-orange-400';

        if (tool.icon.startsWith('ph-')) {
          icon.className = `ph ${tool.icon} text-4xl mb-3 text-orange-400`;
        } else {
          icon.setAttribute('data-lucide', tool.icon);
        }

        const toolName = document.createElement('h3');
        toolName.className = 'font-semibold text-white';
        const toolKey = toolTranslationKeys[tool.name];
        toolName.textContent = toolKey ? t(`${toolKey}.name`) : tool.name;

        toolCard.append(icon, toolName);

        if (tool.subtitle) {
          const toolSubtitle = document.createElement('p');
          toolSubtitle.className = 'text-xs text-gray-400 mt-1 px-2';
          toolSubtitle.textContent = toolKey
            ? t(`${toolKey}.subtitle`)
            : tool.subtitle;
          toolCard.appendChild(toolSubtitle);
        }

        toolsContainer.appendChild(toolCard);
      });

      categoryGroup.append(title, toolsContainer);
      dom.toolGrid.appendChild(categoryGroup);
    });

    // Initialize Lucide icons first
    createIcons({ icons });

    // Initialize animations after tool grid is rendered
    initToolCardsAnimation();
    initScrollReveals();
    initScrollToTopButton();

    // Initialize advanced effects
    init3DCardFlip('.tool-card');
    initMagneticCursor('.btn-gradient');
    initRippleEffect('.tool-card');

    const searchBar = document.getElementById(
      'search-bar'
    ) as HTMLInputElement | null;
    const categoryNavEl = document.getElementById('category-nav');
    const categoryGroups = dom.toolGrid.querySelectorAll('.category-group');

    const searchResultsContainer = document.createElement('div');
    searchResultsContainer.id = 'search-results';
    searchResultsContainer.className =
      'hidden grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6 col-span-full';
    dom.toolGrid.insertBefore(searchResultsContainer, dom.toolGrid.firstChild);

    if (searchBar) {
      searchBar.addEventListener('input', () => {
        const searchTerm = searchBar.value.toLowerCase().trim();

        if (!searchTerm) {
          searchResultsContainer.classList.add('hidden');
          searchResultsContainer.innerHTML = '';
          categoryNavEl?.classList.remove('hidden');
          categoryGroups.forEach((group) => {
            (group as HTMLElement).style.display = '';
            const toolCards = group.querySelectorAll('.tool-card');
            toolCards.forEach((card) => {
              (card as HTMLElement).style.display = '';
            });
          });
          return;
        }

        categoryNavEl?.classList.add('hidden');
        categoryGroups.forEach((group) => {
          (group as HTMLElement).style.display = 'none';
        });

        searchResultsContainer.innerHTML = '';
        searchResultsContainer.classList.remove('hidden');

        const seenToolIds = new Set<string>();
        const candidates: HTMLElement[] = [];

        categoryGroups.forEach((group) => {
          group.querySelectorAll<HTMLElement>('.tool-card').forEach((card) => {
            const toolHref =
              (card as HTMLAnchorElement).href || card.dataset.toolId || '';
            const toolId =
              toolHref.split('/').pop()?.replace('.html', '') ||
              card.querySelector('h3')?.textContent ||
              '';
            if (seenToolIds.has(toolId)) return;
            seenToolIds.add(toolId);
            candidates.push(card);
          });
        });

        const allTools = rankTools(
          candidates,
          (card) => ({
            // Match on both the displayed (possibly translated) and English text.
            name: `${card.querySelector('h3')?.textContent || ''} ${card.dataset.searchName || ''}`.trim(),
            subtitle: `${card.querySelector('p')?.textContent || ''} ${card.dataset.searchSubtitle || ''}`,
            keywords: (card.dataset.keywords || '').split(',').filter(Boolean),
            boost: Number(card.dataset.searchBoost || 0),
            hidden: card.dataset.searchHidden === 'true',
          }),
          searchTerm
        ).map((card) => card.cloneNode(true) as HTMLElement);

        if (allTools.length === 0) {
          const emptyMsg = document.createElement('p');
          emptyMsg.className =
            'col-span-full text-center text-gray-400 py-16 text-lg';
          emptyMsg.textContent = `No tools found for "${searchTerm}"`;
          searchResultsContainer.appendChild(emptyMsg);
        } else {
          allTools.forEach((tool) => {
            searchResultsContainer.appendChild(tool);
          });
        }

        createIcons({ icons });
      });
    }

    window.addEventListener('keydown', function (e) {
      const key = e.key.toLowerCase();
      const isMac = navigator.userAgent.toUpperCase().includes('MAC');
      const isCtrlK = e.ctrlKey && key === 'k';
      const isCmdK = isMac && e.metaKey && key === 'k';

      if ((isCtrlK || isCmdK) && searchBar) {
        e.preventDefault();
        searchBar.focus();
      }
    });

    dom.toolGrid.addEventListener('click', (e) => {
      // All tools now use href and navigate directly - no modal handling needed
    });

    // Category navigation active state function (with animation)
    function updateActiveCategory(categoryId: string) {
      updateActiveCategoryAnimated(categoryId);
    }

    // Scroll spy to update active category on scroll
    const categoryElements = Array.from(
      document.querySelectorAll('.category-group')
    );
    let ticking = false;

    window.addEventListener('scroll', () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          const scrollPosition = window.pageYOffset + 150;

          for (let i = categoryElements.length - 1; i >= 0; i--) {
            const element = categoryElements[i] as HTMLElement;
            if (element.offsetTop <= scrollPosition) {
              updateActiveCategory(element.id);
              break;
            }
          }

          // If we're at the top, highlight "All Tools"
          if (window.pageYOffset < 100) {
            updateActiveCategory('all');
          }

          ticking = false;
        });
        ticking = true;
      }
    });
  }

  if (dom.backToGridBtn) {
    dom.backToGridBtn.addEventListener('click', () => switchView('grid'));
  }

  if (dom.alertOkBtn) {
    dom.alertOkBtn.addEventListener('click', hideAlert);
  }

  const faqAccordion = document.getElementById('faq-accordion');
  if (faqAccordion) {
    faqAccordion.addEventListener('click', (e) => {
      // @ts-expect-error TS(2339) FIXME: Property 'closest' does not exist on type 'EventTa... Remove this comment to see the full error message
      const questionButton = e.target.closest('.faq-question');
      if (!questionButton) return;

      const faqItem = questionButton.parentElement;
      const answer = faqItem.querySelector('.faq-answer');

      faqItem.classList.toggle('open');

      if (faqItem.classList.contains('open')) {
        answer.style.maxHeight = answer.scrollHeight + 'px';
      } else {
        answer.style.maxHeight = '0px';
      }
    });
  }

  createIcons({ icons });
  console.log('Please share our tool and share the love!');

  // Start background WASM preloading on all pages
  startBackgroundPreload();

  const githubStarsElements = [
    document.getElementById('github-stars-desktop'),
    document.getElementById('github-stars-mobile'),
  ];

  if (githubStarsElements.some((el) => el) && !__SIMPLE_MODE__) {
    fetch('https://api.github.com/repos/Champ-Deep/ChamPDF')
      .then((response) => response.json())
      .then((data) => {
        if (data.stargazers_count !== undefined) {
          const formattedStars = formatStars(data.stargazers_count);
          githubStarsElements.forEach((el) => {
            if (el) el.textContent = formattedStars;
          });
        }
      })
      .catch(() => {
        githubStarsElements.forEach((el) => {
          if (el) el.textContent = '-';
        });
      });
  }

  // Initialize Shortcuts System
  ShortcutsManager.init();

  // Initialize Signature Library Modal
  initSignatureLibraryModal();

  // Sign-in: Clerk when configured (VITE_CLERK_PUBLISHABLE_KEY), else the
  // legacy in-app auth modal. Either way accounts stay optional (guest-first).
  if (clerkEnabled()) {
    void initClerkAuth();
    // Self-serve API-key panel (opened from the navbar "API" pill).
    void import('./components/api-access-panel.js').then((m) =>
      m.initApiAccessPanel()
    );
  } else {
    initAuthModal();
    onProfileChange((profile) => {
      console.log('Profile changed:', profile?.email || 'guest');
    });
  }

  // Tab switching for settings modal
  const shortcutsTabBtn = document.getElementById('shortcuts-tab-btn');
  const preferencesTabBtn = document.getElementById('preferences-tab-btn');
  const shortcutsTabContent = document.getElementById('shortcuts-tab-content');
  const preferencesTabContent = document.getElementById(
    'preferences-tab-content'
  );
  const shortcutsTabFooter = document.getElementById('shortcuts-tab-footer');
  const preferencesTabFooter = document.getElementById(
    'preferences-tab-footer'
  );
  const resetShortcutsBtn = document.getElementById('reset-shortcuts-btn');

  if (shortcutsTabBtn && preferencesTabBtn) {
    shortcutsTabBtn.addEventListener('click', () => {
      shortcutsTabBtn.classList.add('bg-red-600', 'text-white');
      shortcutsTabBtn.classList.remove('text-gray-300');
      preferencesTabBtn.classList.remove('bg-red-600', 'text-white');
      preferencesTabBtn.classList.add('text-gray-300');
      shortcutsTabContent?.classList.remove('hidden');
      preferencesTabContent?.classList.add('hidden');
      shortcutsTabFooter?.classList.remove('hidden');
      preferencesTabFooter?.classList.add('hidden');
      resetShortcutsBtn?.classList.remove('hidden');
    });

    preferencesTabBtn.addEventListener('click', () => {
      preferencesTabBtn.classList.add('bg-red-600', 'text-white');
      preferencesTabBtn.classList.remove('text-gray-300');
      shortcutsTabBtn.classList.remove('bg-red-600', 'text-white');
      shortcutsTabBtn.classList.add('text-gray-300');
      preferencesTabContent?.classList.remove('hidden');
      shortcutsTabContent?.classList.add('hidden');
      preferencesTabFooter?.classList.remove('hidden');
      shortcutsTabFooter?.classList.add('hidden');
      resetShortcutsBtn?.classList.add('hidden');
    });
  }

  // Full-width toggle functionality
  const fullWidthToggle = document.getElementById(
    'full-width-toggle'
  ) as HTMLInputElement;
  const toolInterface = document.getElementById('tool-interface');

  const savedFullWidth = localStorage.getItem('fullWidthMode') !== 'false';
  if (fullWidthToggle) {
    fullWidthToggle.checked = savedFullWidth;
    applyFullWidthMode(savedFullWidth);
  }

  function applyFullWidthMode(enabled: boolean) {
    if (toolInterface) {
      if (enabled) {
        toolInterface.classList.remove('max-w-4xl');
      } else {
        toolInterface.classList.add('max-w-4xl');
      }
    }

    // Apply to all page uploaders
    const pageUploaders = document.querySelectorAll('#tool-uploader');
    pageUploaders.forEach((uploader) => {
      if (enabled) {
        uploader.classList.remove('max-w-2xl', 'max-w-5xl');
      } else {
        // Restore original max-width (most are max-w-2xl, add-stamps is max-w-5xl)
        if (
          !uploader.classList.contains('max-w-2xl') &&
          !uploader.classList.contains('max-w-5xl')
        ) {
          uploader.classList.add('max-w-2xl');
        }
      }
    });
  }

  if (fullWidthToggle) {
    fullWidthToggle.addEventListener('change', (e) => {
      const enabled = (e.target as HTMLInputElement).checked;
      localStorage.setItem('fullWidthMode', enabled.toString());
      applyFullWidthMode(enabled);
    });
  }

  // Shortcuts UI Handlers
  if (dom.openShortcutsBtn) {
    dom.openShortcutsBtn.addEventListener('click', () => {
      renderShortcutsList();
      dom.shortcutsModal.classList.remove('hidden');
    });
  }

  if (dom.closeShortcutsModalBtn) {
    dom.closeShortcutsModalBtn.addEventListener('click', () => {
      dom.shortcutsModal.classList.add('hidden');
    });
  }

  // Close modal on outside click
  if (dom.shortcutsModal) {
    dom.shortcutsModal.addEventListener('click', (e) => {
      if (e.target === dom.shortcutsModal) {
        dom.shortcutsModal.classList.add('hidden');
      }
    });
  }

  if (dom.resetShortcutsBtn) {
    dom.resetShortcutsBtn.addEventListener('click', async () => {
      const confirmed = await showWarningModal(
        t('settings.warnings.resetTitle'),
        t('settings.warnings.resetMessage'),
        true
      );

      if (confirmed) {
        ShortcutsManager.reset();
        renderShortcutsList();
      }
    });
  }

  if (dom.exportShortcutsBtn) {
    dom.exportShortcutsBtn.addEventListener('click', () => {
      ShortcutsManager.exportSettings();
    });
  }

  if (dom.importShortcutsBtn) {
    dom.importShortcutsBtn.addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json';
      input.onchange = (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (file) {
          const reader = new FileReader();
          reader.onload = async (e) => {
            const content = e.target?.result as string;
            if (ShortcutsManager.importSettings(content)) {
              renderShortcutsList();
              await showWarningModal(
                t('settings.warnings.importSuccessTitle'),
                t('settings.warnings.importSuccessMessage'),
                false
              );
            } else {
              await showWarningModal(
                t('settings.warnings.importFailTitle'),
                t('settings.warnings.importFailMessage'),
                false
              );
            }
          };
          reader.readAsText(file);
        }
      };
      input.click();
    });
  }

  if (dom.shortcutSearch) {
    dom.shortcutSearch.addEventListener('input', (e) => {
      const term = (e.target as HTMLInputElement).value.toLowerCase();
      const sections = dom.shortcutsList.querySelectorAll('.category-section');

      sections.forEach((section) => {
        const items = section.querySelectorAll('.shortcut-item');
        let visibleCount = 0;

        items.forEach((item) => {
          const text = item.textContent?.toLowerCase() || '';
          if (text.includes(term)) {
            item.classList.remove('hidden');
            visibleCount++;
          } else {
            item.classList.add('hidden');
          }
        });

        if (visibleCount === 0) {
          section.classList.add('hidden');
        } else {
          section.classList.remove('hidden');
        }
      });
    });
  }

  // Reserved shortcuts that commonly conflict with browser/OS functions
  const RESERVED_SHORTCUTS: Record<string, { mac?: string; windows?: string }> =
    {
      'mod+w': { mac: 'Closes tab', windows: 'Closes tab' },
      'mod+t': { mac: 'Opens new tab', windows: 'Opens new tab' },
      'mod+n': { mac: 'Opens new window', windows: 'Opens new window' },
      'mod+shift+n': {
        mac: 'Opens incognito window',
        windows: 'Opens incognito window',
      },
      'mod+q': { mac: 'Quits application (cannot be overridden)' },
      'mod+m': { mac: 'Minimizes window' },
      'mod+h': { mac: 'Hides window' },
      'mod+r': { mac: 'Reloads page', windows: 'Reloads page' },
      'mod+shift+r': { mac: 'Hard reloads page', windows: 'Hard reloads page' },
      'mod+l': { mac: 'Focuses address bar', windows: 'Focuses address bar' },
      'mod+d': { mac: 'Bookmarks page', windows: 'Bookmarks page' },
      'mod+shift+t': {
        mac: 'Reopens closed tab',
        windows: 'Reopens closed tab',
      },
      'mod+shift+w': { mac: 'Closes window', windows: 'Closes window' },
      'mod+tab': { mac: 'Switches tabs', windows: 'Switches apps' },
      'alt+f4': { windows: 'Closes window' },
      'ctrl+tab': { mac: 'Switches tabs', windows: 'Switches tabs' },
    };

  function getReservedShortcutWarning(
    combo: string,
    isMac: boolean
  ): string | null {
    const reserved = RESERVED_SHORTCUTS[combo];
    if (!reserved) return null;

    const description = isMac ? reserved.mac : reserved.windows;
    if (!description) return null;

    return description;
  }

  function showWarningModal(
    title: string,
    message: string,
    confirmMode: boolean = true
  ): Promise<boolean> {
    return new Promise((resolve) => {
      if (
        !dom.warningModal ||
        !dom.warningTitle ||
        !dom.warningMessage ||
        !dom.warningCancelBtn ||
        !dom.warningConfirmBtn
      ) {
        resolve(confirmMode ? confirm(message) : (alert(message), true));
        return;
      }

      dom.warningTitle.textContent = title;
      dom.warningMessage.innerHTML = message;
      dom.warningModal.classList.remove('hidden');
      dom.warningModal.classList.add('flex');

      if (confirmMode) {
        dom.warningCancelBtn.style.display = '';
        dom.warningConfirmBtn.textContent = 'Proceed';
      } else {
        dom.warningCancelBtn.style.display = 'none';
        dom.warningConfirmBtn.textContent = 'OK';
      }

      const handleConfirm = () => {
        cleanup();
        resolve(true);
      };

      const handleCancel = () => {
        cleanup();
        resolve(false);
      };

      const cleanup = () => {
        dom.warningModal?.classList.add('hidden');
        dom.warningModal?.classList.remove('flex');
        dom.warningConfirmBtn?.removeEventListener('click', handleConfirm);
        dom.warningCancelBtn?.removeEventListener('click', handleCancel);
      };

      dom.warningConfirmBtn.addEventListener('click', handleConfirm);
      dom.warningCancelBtn.addEventListener('click', handleCancel);

      // Close on backdrop click
      dom.warningModal.addEventListener(
        'click',
        (e) => {
          if (e.target === dom.warningModal) {
            if (confirmMode) {
              handleCancel();
            } else {
              handleConfirm();
            }
          }
        },
        { once: true }
      );
    });
  }

  function getToolId(tool: any): string {
    if (tool.id) return tool.id;
    if (tool.href) {
      const match = tool.href.match(/\/([^/]+)\.html$/);
      return match ? match[1] : tool.href;
    }
    return 'unknown';
  }

  function renderShortcutsList() {
    if (!dom.shortcutsList) return;
    dom.shortcutsList.innerHTML = '';

    const allShortcuts = ShortcutsManager.getAllShortcuts();
    const isMac = navigator.userAgent.toUpperCase().includes('MAC');
    const allTools = categories.flatMap((c) => c.tools);

    categories.forEach((category) => {
      const section = document.createElement('div');
      section.className = 'category-section mb-6 last:mb-0';

      const header = document.createElement('h3');
      header.className =
        'text-gray-400 text-xs font-bold uppercase tracking-wider mb-3 pl-1';
      // Translate category name
      const categoryKey = categoryTranslationKeys[category.name];
      header.textContent = categoryKey ? t(categoryKey) : category.name;
      section.appendChild(header);

      const itemsContainer = document.createElement('div');
      itemsContainer.className = 'space-y-2';
      section.appendChild(itemsContainer);

      let hasTools = false;

      category.tools.forEach((tool) => {
        hasTools = true;
        const toolId = getToolId(tool);
        const currentShortcut = allShortcuts.get(toolId) || '';

        const item = document.createElement('div');
        item.className =
          'shortcut-item flex items-center justify-between p-3 bg-gray-900 rounded-lg border border-gray-700 hover:border-gray-600 transition-colors';

        const left = document.createElement('div');
        left.className = 'flex items-center gap-3';

        const icon = document.createElement('i');
        icon.className = 'w-5 h-5 text-orange-400';
        icon.setAttribute('data-lucide', tool.icon);

        const name = document.createElement('span');
        name.className = 'text-gray-200 font-medium';
        const toolKey = toolTranslationKeys[tool.name];
        name.textContent = toolKey ? t(`${toolKey}.name`) : tool.name;

        left.append(icon, name);

        const right = document.createElement('div');
        right.className = 'relative';

        const input = document.createElement('input');
        input.type = 'text';
        input.className =
          'shortcut-input w-32 bg-gray-800 border border-gray-600 text-white text-center text-sm rounded px-2 py-1 focus:ring-2 focus:ring-red-500 focus:border-transparent outline-none transition-all';
        input.placeholder = t('settings.clickToSet');
        input.value = formatShortcutDisplay(currentShortcut, isMac);
        input.readOnly = true;

        const clearBtn = document.createElement('button');
        clearBtn.className =
          'absolute -right-2 -top-2 bg-gray-700 hover:bg-red-600 text-white rounded-full p-0.5 hidden group-hover:block shadow-sm';
        clearBtn.innerHTML = '<i data-lucide="x" class="w-3 h-3"></i>';
        if (currentShortcut) {
          right.classList.add('group');
        }

        clearBtn.onclick = (e) => {
          e.stopPropagation();
          ShortcutsManager.setShortcut(toolId, '');
          renderShortcutsList();
        };

        input.onkeydown = async (e) => {
          e.preventDefault();
          e.stopPropagation();

          if (e.key === 'Backspace' || e.key === 'Delete') {
            ShortcutsManager.setShortcut(toolId, '');
            renderShortcutsList();
            return;
          }

          const keys: string[] = [];
          // On Mac: metaKey = Command, ctrlKey = Control
          // On Windows/Linux: metaKey is rare, ctrlKey = Ctrl
          if (isMac) {
            if (e.metaKey) keys.push('mod'); // Command on Mac
            if (e.ctrlKey) keys.push('ctrl'); // Control on Mac (separate from Command)
          } else {
            if (e.ctrlKey || e.metaKey) keys.push('mod'); // Ctrl on Windows/Linux
          }
          if (e.altKey) keys.push('alt');
          if (e.shiftKey) keys.push('shift');

          let key = e.key.toLowerCase();

          if (e.altKey && e.code) {
            if (e.code.startsWith('Key')) {
              key = e.code.slice(3).toLowerCase();
            } else if (e.code.startsWith('Digit')) {
              key = e.code.slice(5);
            }
          }

          const isModifier = ['control', 'shift', 'alt', 'meta'].includes(key);
          const isDeadKey = key === 'dead' || key.startsWith('dead');

          // Ignore dead keys (used for accented characters on Mac with Option key)
          if (isDeadKey) {
            input.value = formatShortcutDisplay(
              ShortcutsManager.getShortcut(toolId) || '',
              isMac
            );
            return;
          }

          if (!isModifier) {
            keys.push(key);
          }

          const combo = keys.join('+');

          input.value = formatShortcutDisplay(combo, isMac);

          if (!isModifier) {
            const existingToolId = ShortcutsManager.findToolByShortcut(combo);

            if (existingToolId && existingToolId !== toolId) {
              const existingTool = allTools.find(
                (t) => getToolId(t) === existingToolId
              );
              const existingToolName = existingTool?.name || existingToolId;
              const displayCombo = formatShortcutDisplay(combo, isMac);

              const existingToolKey = existingTool
                ? toolTranslationKeys[existingTool.name]
                : null;
              const translatedToolName = existingToolKey
                ? t(`${existingToolKey}.name`)
                : existingToolName;

              await showWarningModal(
                t('settings.warnings.alreadyInUse'),
                `<strong>${displayCombo}</strong> ${t('settings.warnings.assignedTo')}<br><br>` +
                  `<em>"${translatedToolName}"</em><br><br>` +
                  t('settings.warnings.chooseDifferent'),
                false
              );

              input.value = formatShortcutDisplay(
                ShortcutsManager.getShortcut(toolId) || '',
                isMac
              );
              input.classList.remove('border-red-500', 'text-orange-400');
              input.blur();
              return;
            }

            const reservedWarning = getReservedShortcutWarning(combo, isMac);
            if (reservedWarning) {
              const displayCombo = formatShortcutDisplay(combo, isMac);
              const shouldProceed = await showWarningModal(
                t('settings.warnings.reserved'),
                `<strong>${displayCombo}</strong> ${t('settings.warnings.commonlyUsed')}<br><br>` +
                  `"<em>${reservedWarning}</em>"<br><br>` +
                  `${t('settings.warnings.unreliable')}<br><br>` +
                  t('settings.warnings.useAnyway')
              );

              if (!shouldProceed) {
                // Revert display
                input.value = formatShortcutDisplay(
                  ShortcutsManager.getShortcut(toolId) || '',
                  isMac
                );
                input.classList.remove('border-red-500', 'text-orange-400');
                input.blur();
                return;
              }
            }

            ShortcutsManager.setShortcut(toolId, combo);
            // Re-render to update all inputs (show conflicts in real-time)
            renderShortcutsList();
          }
        };

        input.onkeyup = (e) => {
          // If the user releases a modifier without pressing a main key, revert to saved
          const key = e.key.toLowerCase();
          if (['control', 'shift', 'alt', 'meta'].includes(key)) {
            const currentSaved = ShortcutsManager.getShortcut(toolId);
          }
        };

        input.onfocus = () => {
          input.value = t('settings.pressKeys');
          input.classList.add('border-red-500', 'text-orange-400');
        };

        input.onblur = () => {
          input.value = formatShortcutDisplay(
            ShortcutsManager.getShortcut(toolId) || '',
            isMac
          );
          input.classList.remove('border-red-500', 'text-orange-400');
        };

        right.append(input);
        if (currentShortcut) right.append(clearBtn);

        item.append(left, right);
        itemsContainer.appendChild(item);
      });

      if (hasTools) {
        dom.shortcutsList.appendChild(section);
      }
    });

    createIcons({ icons });
  }

  // Note: Scroll to top button animation is now handled by initScrollToTopButton()
  // in the homepage animations section above

  // Initialize micro-interactions (button press, icon hover, etc.)
  initAllMicroInteractions();

  // Rewrite links after all dynamic content is fully loaded
  rewriteLinks();
};

window.addEventListener('load', init);
window.addEventListener('load', () => void initWorkbench());
