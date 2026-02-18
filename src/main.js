/**
 * Main Application Entry Point
 * Wires together all components and handles user interactions
 */

import {
    getAvailableWallets,
    connectWallet,
    disconnectWallet,
    isWalletConnected,
    getCurrentAddress,
    autoConnect,
    setAccountPicker,
    onAccountChange,
} from './utils/wallet.js';
import {
    showSuccess,
    showError,
    showInfo
} from './utils/notifications.js';
import {
    readFileAsArrayBuffer,
    readFileAsText,
    validateFileSize,
    downloadFile,
    formatSUI,
    truncateAddress,
    copyToClipboard,
    copyableId,
    initCopyableClickHandler,
    formatBytes,
    formatDate,
} from './utils/file-utils.js';
import {
    generateSymmetricKey,
    exportSymmetricKey,
    importSymmetricKey,
    encryptFile,
    decryptFile,
    toBase64,
    fromBase64,
} from './services/file-crypto.js';
import {
    encryptSymmetricKey,
    decryptSymmetricKey,
    initializeSealClient,
} from './services/seal-encryption.js';
import {
    createPayStation,
    queryUserPayStationTickets,
    getPayStationDetails,
    payForAccess,
    findCapabilityForStation,
    queryUserCapabilities,
    withdrawFunds,
    deletePayStation,
    burnCapability,
} from './services/pay-station.js';
import {
    uploadEncryptedToWalrus,
    generateDecryptUrl,
    deleteWalrusBlob,
} from './services/walrus-upload.js';
import {
    downloadEncryptedFromWalrus,
    getBlobMetadata,
    getUserEncryptedBlobs,
    truncateObjectId,
    getCurrentEpoch,
} from './services/walrus-download.js';

// Global state
let encryptedPackage = null;
let walrusBlobPackage = null;
let currentTab = 'access';
let pendingDecryptId = null;

// Cache for beneficiary blob lookups (shared across subscriptions)
const beneficiaryBlobCache = {};

/**
 * Initialize the application
 */
async function init() {
    // Initialize Seal client
    initializeSealClient();

    // Set up copyable ID click handlers
    initCopyableClickHandler();

    // Register the account picker for multi-account wallets
    setAccountPicker(showAccountPicker);

    // Subscribe to account changes (wallet extension switches, visibility polling)
    onAccountChange((account) => {
        if (account) {
            onWalletConnected(account);
        } else {
            onWalletDisconnected();
        }
    });

    // Set up event listeners
    setupEventListeners();

    // Handle URL routing
    handleUrlRouting();

    // Listen for hash changes
    window.addEventListener('hashchange', handleHashChange);

    // Try to auto-connect wallet
    try {
        const account = await autoConnect();
        if (account) {
            onWalletConnected(account);
        }
    } catch (error) {
        console.warn('Auto-connect failed:', error);
    }
}

/**
 * Handle URL routing on page load
 */
function handleUrlRouting() {
    const params = new URLSearchParams(window.location.search);
    const decryptId = params.get('access');

    if (decryptId && decryptId.startsWith('0x')) {
        // Redirect to access tab with ID
        pendingDecryptId = decryptId;
        // Clear the query parameter and set hash
        window.history.replaceState({}, '', `${window.location.pathname}#access`);
        switchTab('access');
        // Show the Walrus access card and pre-fill the ID
        document.getElementById('walrusAccessSection').style.display = 'block';
        document.getElementById('toggleWalrusAccessBtn').textContent = 'Walrus File \u25BC';
        document.getElementById('walrusObjectIdInput').value = decryptId;
        // Auto-fetch will happen after wallet connects or immediately if connected
        if (isWalletConnected()) {
            handleFetchBlob();
        }
    } else {
        // Handle hash-based routing
        handleHashChange();
    }
}

/**
 * Handle hash change for tab routing
 */
function handleHashChange() {
    let hash = window.location.hash.slice(1) || 'access';
    // Backwards compatibility: #channels -> #share
    if (hash === 'channels') hash = 'share';
    const validTabs = ['share', 'access'];

    if (validTabs.includes(hash)) {
        switchTab(hash);
    } else {
        switchTab('access');
    }
}

/**
 * Switch to a tab
 */
function switchTab(tabName) {
    currentTab = tabName;

    // Update tab buttons
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tabName);
    });

    // Update tab panels
    document.querySelectorAll('.tab-panel').forEach(panel => {
        panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });

    // Update URL hash without triggering hashchange
    if (window.location.hash !== `#${tabName}`) {
        window.history.pushState({}, '', `#${tabName}`);
    }
}

/**
 * Set up all event listeners
 */
function setupEventListeners() {
    // Tab navigation
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            window.location.hash = tab;
        });
    });

    // Walrus access toggle
    const walrusToggleBtn = document.getElementById('toggleWalrusAccessBtn');
    walrusToggleBtn.addEventListener('click', () => {
        const section = document.getElementById('walrusAccessSection');
        const opening = section.style.display === 'none';
        section.style.display = opening ? 'block' : 'none';
        walrusToggleBtn.textContent = opening ? 'Walrus File \u25BC' : 'Walrus File \u25B2';
    });

    // Local file toggle
    const localToggleBtn = document.getElementById('toggleLocalFileBtn');
    localToggleBtn.addEventListener('click', () => {
        const section = document.getElementById('localFileSection');
        const opening = section.style.display === 'none';
        section.style.display = opening ? 'block' : 'none';
        localToggleBtn.textContent = opening ? 'Local File \u25BC' : 'Local File \u25B2';
    });

    // Create channel toggle
    document.getElementById('toggleCreateChannelBtn').addEventListener('click', () => {
        const form = document.getElementById('createChannelForm');
        const btn = document.getElementById('toggleCreateChannelBtn');
        const isVisible = form.style.display !== 'none';
        form.style.display = isVisible ? 'none' : 'block';
        btn.textContent = isVisible ? '+ New Channel' : 'Cancel';
    });

    // Wallet connection
    document.getElementById('connectWalletBtn').addEventListener('click', handleConnectWallet);
    document.getElementById('dropdownDisconnectBtn').addEventListener('click', handleDisconnectWallet);

    // Wallet address dropdown toggle
    document.getElementById('walletAddressBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        const dropdown = document.getElementById('walletDropdown');
        dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
    });

    // Copy full address from dropdown
    document.getElementById('copyAddressBtn').addEventListener('click', () => {
        const address = document.getElementById('walletAddressBtn').dataset.fullAddress;
        if (address) {
            copyToClipboard(address);
            showSuccess('Address copied');
        }
    });

    // Close wallet dropdown on outside click
    document.addEventListener('click', (e) => {
        const connected = document.getElementById('walletConnected');
        if (connected && !connected.contains(e.target)) {
            document.getElementById('walletDropdown').style.display = 'none';
        }
    });

    // Access tab - Walrus
    document.getElementById('walrusObjectIdInput').addEventListener('input', updateFetchBlobButton);
    document.getElementById('fetchBlobBtn').addEventListener('click', handleFetchBlob);
    document.getElementById('decryptBlobBtn').addEventListener('click', handleDecryptBlob);
    document.getElementById('payAndDecryptBtn').addEventListener('click', handlePayAndDecryptBlob);

    // Access tab - Local file
    document.getElementById('encryptedFileInput').addEventListener('change', handleEncryptedFileSelect);
    document.getElementById('decryptBtn').addEventListener('click', handleDecryptFile);
    document.getElementById('refreshCapabilitiesBtn').addEventListener('click', handleRefreshCapabilities);

    // Share tab — channels
    document.getElementById('createStationBtn').addEventListener('click', handleCreateStation);
    document.getElementById('refreshMyStationsBtn').addEventListener('click', handleRefreshStations);
}

/**
 * Handle wallet connection — shows wallet picker if multiple wallets installed
 */
async function handleConnectWallet() {
    try {
        const suiWallets = getAvailableWallets();

        if (suiWallets.length === 0) {
            showError('No Sui wallets found. Please install a Sui wallet extension.');
            return;
        }

        let wallet;
        if (suiWallets.length === 1) {
            wallet = suiWallets[0];
        } else {
            wallet = await showWalletPicker(suiWallets);
            if (!wallet) return; // user cancelled
        }

        showInfo(`Connecting to ${wallet.name}...`);
        const account = await connectWallet(wallet);
        if (!account) return; // user cancelled account picker

        onWalletConnected(account);
        showSuccess(`Connected to ${wallet.name}`);
    } catch (error) {
        console.error('Failed to connect wallet:', error);
        showError('Failed to connect wallet: ' + (error.message || 'Unknown error'));
    }
}

/**
 * Handle wallet disconnection
 */
async function handleDisconnectWallet() {
    await disconnectWallet();
    onWalletDisconnected();
    showInfo('Wallet disconnected');
}

/**
 * When wallet is connected — update UI, load user data
 */
function onWalletConnected(account) {
    if (!account || !account.address) {
        showError('Invalid account object received from wallet');
        console.error('Account object:', account);
        return;
    }

    const address = account.address;

    // Update header UI: hide connect button, show address button
    document.getElementById('connectWalletBtn').style.display = 'none';
    const connectedDiv = document.getElementById('walletConnected');
    connectedDiv.style.display = 'block';

    const addrBtn = document.getElementById('walletAddressBtn');
    addrBtn.textContent = truncateAddress(address);
    addrBtn.dataset.fullAddress = address;

    // Ensure dropdown is closed on reconnect
    document.getElementById('walletDropdown').style.display = 'none';
    document.getElementById('walletFullAddress').textContent = address;

    // Set beneficiary address for channel creation
    document.getElementById('beneficiaryAddress').value = address;

    // Enable buttons
    document.getElementById('createStationBtn').disabled = false;
    updateFetchBlobButton();

    // Load user data
    handleRefreshStations();
    handleRefreshCapabilities();

    // If we have a pending decrypt ID, fetch it now
    if (pendingDecryptId) {
        document.getElementById('walrusObjectIdInput').value = pendingDecryptId;
        handleFetchBlob();
        pendingDecryptId = null;
    }
}

/**
 * When wallet is disconnected — reset UI
 */
function onWalletDisconnected() {
    // Update header UI
    document.getElementById('connectWalletBtn').style.display = 'block';
    document.getElementById('walletConnected').style.display = 'none';
    document.getElementById('walletDropdown').style.display = 'none';
    document.getElementById('beneficiaryAddress').value = '';

    // Disable buttons
    document.getElementById('createStationBtn').disabled = true;
    document.getElementById('fetchBlobBtn').disabled = true;
    document.getElementById('decryptBtn').disabled = true;

    // Clear lists
    document.getElementById('myStations').innerHTML = '';
    document.getElementById('myCapabilities').innerHTML = '';

    // Show empty messages
    document.getElementById('noStationsMessage').style.display = 'block';
    document.getElementById('noCapabilitiesMessage').style.display = 'block';
}

// ==================== Picker Modals ====================

/**
 * Show a wallet picker modal. Returns the selected wallet or null if cancelled.
 */
function showWalletPicker(wallets) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'picker-overlay';

        const modal = document.createElement('div');
        modal.className = 'picker-modal';

        const title = document.createElement('h3');
        title.textContent = 'Select Wallet';
        modal.appendChild(title);

        const list = document.createElement('div');
        list.className = 'picker-list';

        for (const wallet of wallets) {
            const item = document.createElement('button');
            item.className = 'picker-item';

            if (wallet.icon) {
                const icon = document.createElement('img');
                icon.src = wallet.icon;
                icon.alt = wallet.name;
                icon.className = 'picker-item-icon';
                icon.onerror = () => { icon.style.display = 'none'; };
                item.appendChild(icon);
            }

            const name = document.createElement('span');
            name.textContent = wallet.name;
            item.appendChild(name);

            item.addEventListener('click', () => { cleanup(); resolve(wallet); });
            list.appendChild(item);
        }
        modal.appendChild(list);

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'btn btn-secondary btn-sm';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.marginTop = '12px';
        cancelBtn.addEventListener('click', () => { cleanup(); resolve(null); });
        modal.appendChild(cancelBtn);

        overlay.appendChild(modal);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) { cleanup(); resolve(null); }
        });

        function cleanup() { overlay.remove(); }
        document.body.appendChild(overlay);
    });
}

/**
 * Show an account picker modal. Returns the selected account or null if cancelled.
 */
function showAccountPicker(accounts) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'picker-overlay';

        const modal = document.createElement('div');
        modal.className = 'picker-modal';

        const title = document.createElement('h3');
        title.textContent = 'Select Account';
        modal.appendChild(title);

        const list = document.createElement('div');
        list.className = 'picker-list';

        for (const account of accounts) {
            const item = document.createElement('button');
            item.className = 'picker-item';

            const addr = document.createElement('span');
            addr.className = 'picker-item-address';
            addr.textContent = account.label
                ? `${account.label} (${truncateAddress(account.address)})`
                : account.address;
            item.appendChild(addr);

            item.addEventListener('click', () => { cleanup(); resolve(account); });
            list.appendChild(item);
        }
        modal.appendChild(list);

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'btn btn-secondary btn-sm';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.marginTop = '12px';
        cancelBtn.addEventListener('click', () => { cleanup(); resolve(null); });
        modal.appendChild(cancelBtn);

        overlay.appendChild(modal);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) { cleanup(); resolve(null); }
        });

        function cleanup() { overlay.remove(); }
        document.body.appendChild(overlay);
    });
}

/**
 * Handle create pay station
 */
async function handleCreateStation() {
    if (!isWalletConnected()) {
        showError('Please connect your wallet first');
        return;
    }

    const beneficiary = document.getElementById('beneficiaryAddress').value;
    const price = document.getElementById('priceInput').value;

    if (!price || parseFloat(price) <= 0) {
        showError('Please enter a valid price');
        return;
    }

    const btn = document.getElementById('createStationBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Creating...';

    try {
        showInfo('Creating channel...');

        const result = await createPayStation(beneficiary, parseFloat(price));

        showSuccess(`Channel created! ID: ${truncateAddress(result.stationId)}`);

        // Refresh channels list
        await handleRefreshStations();

        // Collapse the form and reset
        document.getElementById('createChannelForm').style.display = 'none';
        document.getElementById('toggleCreateChannelBtn').textContent = '+ New Channel';
        document.getElementById('priceInput').value = '';
    } catch (error) {
        console.error('Failed to create channel:', error);
        showError('Failed to create channel: ' + error.message);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Create Channel';
    }
}

/**
 * Handle refresh pay stations
 */
async function handleRefreshStations() {
    if (!isWalletConnected()) return;

    const noStationsMessage = document.getElementById('noStationsMessage');
    const stationsList = document.getElementById('myStations');

    try {
        const address = getCurrentAddress();
        const tickets = await queryUserPayStationTickets(address);

        stationsList.innerHTML = '';

        if (tickets.length === 0) {
            if (noStationsMessage) noStationsMessage.style.display = 'block';
            return;
        }

        if (noStationsMessage) noStationsMessage.style.display = 'none';

        for (const ticket of tickets) {
            const details = await getPayStationDetails(ticket.stationId);
            details.ticketId = ticket.ticketId;
            const item = createStationListItem(details);
            stationsList.appendChild(item);
        }
    } catch (error) {
        console.error('Failed to refresh stations:', error);
        showError('Failed to load channels');
    }
}

/**
 * Create station list item element with inline share form and files
 */
function createStationListItem(station) {
    const div = document.createElement('div');
    div.className = 'channel-item';

    div.innerHTML = `
        <div class="channel-item-header">
            <strong>Channel: ${copyableId(station.stationId)}</strong>
            <div class="channel-actions">
                <button class="btn btn-primary btn-sm share-file-toggle">Share &#9650;</button>
                <button class="btn btn-primary btn-sm show-files-toggle">Files &#9650;</button>
                <button class="btn btn-secondary btn-sm copy-station-btn" title="Copy Channel ID">Copy ID</button>
                <button class="btn btn-secondary btn-sm withdraw-btn">Withdraw</button>
                <button class="btn btn-sm delete-channel-btn" title="Delete this channel">Delete</button>
            </div>
        </div>
        <div class="channel-info">
            <span>Price: ${formatSUI(station.amount)} SUI</span>
            <span>Revenue: ${formatSUI(station.balance)} SUI</span>
            <span>Subscribers: ${station.totalPayments}</span>
        </div>
        <div class="channel-share-form" style="display: none;">
            <div class="form-group">
                <input type="file" class="input channel-file-input">
                <small class="help-text">Anyone who subscribes to this channel can access this file</small>
            </div>
            <div class="btn-group">
                <button class="btn btn-secondary btn-sm channel-share-download-btn" disabled>Share & Download</button>
                <button class="btn btn-primary btn-sm channel-share-walrus-btn" disabled>Share to Walrus</button>
            </div>
            <div class="channel-upload-result" style="display: none;"></div>
        </div>
        <div class="channel-files-container" style="display: none;"></div>
    `;

    wireChannelItemHandlers(div, station);
    return div;
}

/**
 * Wire up all event handlers within a channel card
 */
function wireChannelItemHandlers(div, station) {
    const stationId = station.stationId;

    // Copy ID
    div.querySelector('.copy-station-btn').addEventListener('click', () => {
        copyToClipboard(stationId);
        showSuccess('Channel ID copied!');
    });

    // Withdraw
    div.querySelector('.withdraw-btn').addEventListener('click', () => handleWithdraw(stationId));

    // Delete
    div.querySelector('.delete-channel-btn').addEventListener('click', () =>
        handleDeleteStation(stationId, station.ticketId));

    // Share file toggle
    const shareForm = div.querySelector('.channel-share-form');
    const shareBtn = div.querySelector('.share-file-toggle');
    shareBtn.addEventListener('click', () => {
        const opening = shareForm.style.display === 'none';
        shareForm.style.display = opening ? 'block' : 'none';
        shareBtn.textContent = opening ? 'Share \u25BC' : 'Share \u25B2';
    });

    // File input change
    const fileInput = div.querySelector('.channel-file-input');
    const downloadBtn = div.querySelector('.channel-share-download-btn');
    const walrusBtn = div.querySelector('.channel-share-walrus-btn');

    fileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            try { validateFileSize(file); } catch (err) { showError(err.message); e.target.value = ''; return; }
        }
        const hasFile = !!file && isWalletConnected();
        downloadBtn.disabled = !hasFile;
        walrusBtn.disabled = !hasFile;
    });

    // Share & Download
    downloadBtn.addEventListener('click', () =>
        handleChannelShareDownload(stationId, fileInput, downloadBtn));

    // Share to Walrus
    walrusBtn.addEventListener('click', () =>
        handleChannelShareToWalrus(stationId, fileInput, walrusBtn, div));

    // Show files toggle
    const filesContainer = div.querySelector('.channel-files-container');
    const filesBtn = div.querySelector('.show-files-toggle');
    filesBtn.addEventListener('click', () => {
        if (filesContainer.style.display === 'none') {
            filesContainer.style.display = 'block';
            filesBtn.textContent = 'Files \u25BC';
            loadChannelFiles(stationId, filesContainer);
        } else {
            filesContainer.style.display = 'none';
            filesBtn.textContent = 'Files \u25B2';
        }
    });
}

/**
 * Encrypt a file for a channel, returning the sealed package data
 */
async function encryptFileForChannel(file, stationId) {
    const fileData = await readFileAsArrayBuffer(file);

    const filenameBytes = new TextEncoder().encode(file.name);
    const filenameLengthBytes = new Uint8Array(4);
    new DataView(filenameLengthBytes.buffer).setUint32(0, filenameBytes.length, false);

    const combinedData = new Uint8Array(4 + filenameBytes.length + fileData.byteLength);
    combinedData.set(filenameLengthBytes, 0);
    combinedData.set(filenameBytes, 4);
    combinedData.set(new Uint8Array(fileData), 4 + filenameBytes.length);

    const symmetricKey = await generateSymmetricKey();
    const { encryptedData, iv } = await encryptFile(combinedData.buffer, symmetricKey);
    const symmetricKeyBytes = await exportSymmetricKey(symmetricKey);
    const encryptedKey = await encryptSymmetricKey(symmetricKeyBytes, stationId);

    return {
        version: '2.0',
        payStationId: stationId,
        encryptedFile: toBase64(encryptedData),
        encryptedKey: toBase64(encryptedKey),
        iv: toBase64(iv),
    };
}

/**
 * Share file via download (per-channel)
 */
async function handleChannelShareDownload(stationId, fileInput, btn) {
    const file = fileInput.files[0];
    if (!file) {
        showError('Please select a file');
        return;
    }

    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Sharing...';

    try {
        showInfo('Sharing file...');

        const encryptedPackageData = await encryptFileForChannel(file, stationId);

        const packageJson = JSON.stringify(encryptedPackageData, null, 2);
        downloadFile(
            new Blob([packageJson], { type: 'application/json' }),
            `${file.name}.turnstile.json`
        );

        showSuccess('File shared!');
        fileInput.value = '';
        // Collapse the share form and reset arrow
        const channelItem = btn.closest('.channel-item');
        btn.closest('.channel-share-form').style.display = 'none';
        channelItem.querySelector('.share-file-toggle').textContent = 'Share \u25B2';
    } catch (error) {
        showError('Sharing failed: ' + error.message);
    } finally {
        btn.textContent = 'Share & Download';
        btn.disabled = !fileInput.files[0];
    }
}

/**
 * Share file via Walrus upload (per-channel)
 */
async function handleChannelShareToWalrus(stationId, fileInput, btn, channelDiv) {
    const file = fileInput.files[0];
    if (!file) {
        showError('Please select a file');
        return;
    }

    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Sharing...';

    try {
        showInfo('Sharing file...');

        const encryptedPackageData = await encryptFileForChannel(file, stationId);

        btn.innerHTML = '<span class="spinner"></span> Uploading...';
        showInfo('Uploading to Walrus...');

        const result = await uploadEncryptedToWalrus(encryptedPackageData);
        const shareUrl = generateDecryptUrl(result.objectId);

        showSuccess('Uploaded to Walrus!');

        // Show result within the channel card
        const resultDiv = channelDiv.querySelector('.channel-upload-result');
        resultDiv.style.display = 'block';
        resultDiv.innerHTML = `
            <p><strong>Uploaded!</strong></p>
            <div class="copy-box">
                <code>${truncateObjectId(result.objectId)}</code>
                <button class="btn btn-secondary btn-sm copy-obj-btn">Copy ID</button>
            </div>
            <div class="copy-box">
                <code>${shareUrl.length > 60 ? shareUrl.slice(0, 57) + '...' : shareUrl}</code>
                <button class="btn btn-secondary btn-sm copy-url-btn">Copy Link</button>
            </div>
            <button class="btn btn-secondary btn-sm done-btn" style="margin-top: 8px;">Done</button>
        `;
        resultDiv.querySelector('.copy-obj-btn').addEventListener('click', () => {
            copyToClipboard(result.objectId);
            showSuccess('Object ID copied!');
        });
        resultDiv.querySelector('.copy-url-btn').addEventListener('click', () => {
            copyToClipboard(shareUrl);
            showSuccess('Share URL copied!');
        });
        resultDiv.querySelector('.done-btn').addEventListener('click', () => {
            resultDiv.style.display = 'none';
            resultDiv.innerHTML = '';
            channelDiv.querySelector('.channel-share-form').style.display = 'none';
            channelDiv.querySelector('.share-file-toggle').textContent = 'Share \u25B2';
        });

        fileInput.value = '';

        // Invalidate blob cache so "Show files" picks up the new file
        delete beneficiaryBlobCache[getCurrentAddress()];

    } catch (error) {
        showError('Failed: ' + error.message);
    } finally {
        btn.textContent = 'Share to Walrus';
        btn.disabled = !fileInput.files[0];
    }
}

/**
 * Lazy-load files for a channel
 */
async function loadChannelFiles(stationId, container) {
    container.innerHTML = '<span class="spinner"></span> Loading files...';
    try {
        const address = getCurrentAddress();
        let allBlobs = beneficiaryBlobCache[address];
        if (!allBlobs) {
            allBlobs = await getUserEncryptedBlobs(address);
            beneficiaryBlobCache[address] = allBlobs;
        }
        const channelBlobs = allBlobs.filter(b => b.payStationId === stationId);
        const currentEpoch = await getCurrentEpoch();

        if (channelBlobs.length === 0) {
            container.innerHTML = '<small class="help-text">No files yet</small>';
            return;
        }

        container.innerHTML = `<small class="help-text">${channelBlobs.length} file${channelBlobs.length !== 1 ? 's' : ''}</small>`;
        for (const blob of channelBlobs) {
            const item = createChannelFileItem(blob, currentEpoch);
            container.appendChild(item);
        }
    } catch (error) {
        console.error('Failed to load channel files:', error);
        container.innerHTML = '<small class="help-text">Failed to load files</small>';
    }
}

/**
 * Create a file item element with uniform info display and custom action buttons
 * @param {Object} blob - Blob object with objectId, createdAt, expiryEpoch
 * @param {number} currentEpoch - Current Walrus epoch
 * @param {Array<{label: string, className?: string, title?: string, onClick: Function}>} actions - Action buttons
 * @returns {HTMLElement} File item element
 */
function createFileItem(blob, currentEpoch, actions) {
    const div = document.createElement('div');
    div.className = 'blob-item';

    const suiscanUrl = `https://suiscan.xyz/mainnet/object/${blob.objectId}`;

    let expiryDisplay = '?';
    if (blob.expiryEpoch && currentEpoch) {
        const remaining = blob.expiryEpoch - currentEpoch;
        if (remaining > 0) {
            expiryDisplay = `in ~${remaining} epoch${remaining !== 1 ? 's' : ''}`;
        } else {
            expiryDisplay = 'expired';
        }
    } else if (blob.expiryEpoch) {
        expiryDisplay = `Epoch ${blob.expiryEpoch}`;
    }

    div.innerHTML = `
        <div class="blob-item-info">
            <div class="blob-item-id">
                <a href="${suiscanUrl}" target="_blank" rel="noopener" class="link" title="View on Suiscan">${truncateObjectId(blob.objectId)}</a>
            </div>
            <div class="blob-item-details">
                ${blob.createdAt ? `<span>${formatDate(blob.createdAt)}</span>` : ''}
                <span>Expires ${expiryDisplay}</span>
            </div>
        </div>
        <div class="blob-item-actions"></div>
    `;

    const actionsDiv = div.querySelector('.blob-item-actions');
    for (const action of actions) {
        const btn = document.createElement('button');
        btn.className = action.className || 'btn btn-secondary btn-sm';
        btn.textContent = action.label;
        if (action.title) btn.title = action.title;
        btn.addEventListener('click', action.onClick);
        actionsDiv.appendChild(btn);
    }

    return div;
}

/**
 * Create a file item for the Share tab (owner view: Copy Link + Delete)
 */
function createChannelFileItem(blob, currentEpoch) {
    const shareUrl = generateDecryptUrl(blob.objectId);

    return createFileItem(blob, currentEpoch, [
        {
            label: 'Copy Link',
            className: 'copy-link-btn',
            title: 'Copy access link',
            onClick: async () => {
                const success = await copyToClipboard(shareUrl);
                if (success) showSuccess('Access link copied!');
                else showError('Failed to copy');
            },
        },
        {
            label: 'Delete',
            className: 'delete-blob-btn btn btn-sm',
            title: 'Delete file',
            onClick: async (e) => {
                if (!confirm('Are you sure you want to delete this file? This cannot be undone.')) return;
                const deleteBtn = e.currentTarget;
                deleteBtn.disabled = true;
                deleteBtn.innerHTML = '<span class="spinner"></span>';
                try {
                    showInfo('Deleting file...');
                    await deleteWalrusBlob(blob.objectId);
                    showSuccess('File deleted!');
                    deleteBtn.closest('.blob-item').remove();
                    delete beneficiaryBlobCache[getCurrentAddress()];
                } catch (error) {
                    showError('Failed to delete: ' + error.message);
                    deleteBtn.disabled = false;
                    deleteBtn.textContent = 'Delete';
                }
            },
        },
    ]);
}

/**
 * Create a file item for the Access tab (subscriber view: Access button)
 */
function createSubscriptionFileItem(blob, currentEpoch) {
    return createFileItem(blob, currentEpoch, [
        {
            label: 'Access',
            className: 'btn btn-primary btn-sm',
            onClick: () => {
                document.getElementById('walrusAccessSection').style.display = 'block';
                document.getElementById('toggleWalrusAccessBtn').textContent = 'Walrus File \u25BC';
                document.getElementById('walrusObjectIdInput').value = blob.objectId;
                switchTab('access');
                window.location.hash = 'access';
                handleFetchBlob();
            },
        },
    ]);
}

/**
 * Handle withdraw funds
 */
async function handleWithdraw(stationId) {
    if (!confirm('Withdraw all revenue from this channel?')) {
        return;
    }

    try {
        showInfo('Withdrawing revenue...');
        await withdrawFunds(stationId);
        showSuccess('Revenue withdrawn!');
        await handleRefreshStations();
    } catch (error) {
        console.error('Failed to withdraw:', error);
        showError('Failed to withdraw: ' + error.message);
    }
}

/**
 * Handle delete pay station
 */
async function handleDeleteStation(stationId, ticketId) {
    if (!confirm('Are you sure you want to delete this channel? Any remaining revenue will be returned to you. This cannot be undone.')) {
        return;
    }

    try {
        showInfo('Deleting channel...');
        await deletePayStation(stationId, ticketId);
        showSuccess('Channel deleted!');
        await handleRefreshStations();
    } catch (error) {
        console.error('Failed to delete channel:', error);
        showError('Failed to delete channel: ' + error.message);
    }
}

/**
 * Update fetch blob button state
 */
function updateFetchBlobButton() {
    const objectId = document.getElementById('walrusObjectIdInput').value.trim();
    const btn = document.getElementById('fetchBlobBtn');
    btn.disabled = !isWalletConnected() || !objectId.startsWith('0x');
}

/**
 * Handle fetch blob from Walrus
 */
async function handleFetchBlob() {
    const objectId = document.getElementById('walrusObjectIdInput').value.trim();

    if (!objectId || !objectId.startsWith('0x')) {
        showError('Please enter a valid Walrus file ID');
        return;
    }

    const btn = document.getElementById('fetchBlobBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Fetching...';

    const blobInfoEl = document.getElementById('blobInfo');
    const statusEl = document.getElementById('blobDecryptStatus');
    const actionsEl = document.getElementById('blobDecryptActions');

    blobInfoEl.style.display = 'none';
    statusEl.style.display = 'none';
    actionsEl.style.display = 'none';

    try {
        showInfo('Fetching file from Walrus...');

        walrusBlobPackage = await downloadEncryptedFromWalrus(objectId);
        const metadata = await getBlobMetadata(objectId);
        const stationDetails = await getPayStationDetails(walrusBlobPackage.payStationId);

        document.getElementById('blobPayStationId').innerHTML = copyableId(walrusBlobPackage.payStationId, truncateObjectId(walrusBlobPackage.payStationId));
        document.getElementById('blobPrice').textContent = formatSUI(stationDetails.amount);
        document.getElementById('blobExpiry').textContent = metadata.expiryEpoch || 'Unknown';
        blobInfoEl.style.display = 'block';

        const address = getCurrentAddress();
        const capabilityId = await findCapabilityForStation(walrusBlobPackage.payStationId, address);

        statusEl.style.display = 'block';
        actionsEl.style.display = 'flex';

        if (capabilityId) {
            statusEl.innerHTML = 'You have access';
            statusEl.style.backgroundColor = '#d4edda';
            statusEl.style.borderColor = '#c3e6cb';
            document.getElementById('decryptBlobBtn').disabled = false;
            document.getElementById('payAndDecryptBtn').style.display = 'none';
        } else {
            const price = formatSUI(stationDetails.amount);
            statusEl.innerHTML = `Subscribe for ${price} SUI to access`;
            statusEl.style.backgroundColor = '#fff3cd';
            statusEl.style.borderColor = '#ffeeba';
            document.getElementById('decryptBlobBtn').disabled = true;
            document.getElementById('payAndDecryptBtn').style.display = 'block';
            document.getElementById('payAndDecryptBtn').textContent = `Subscribe for ${price} SUI`;
        }

        showSuccess('File found!');

    } catch (error) {
        console.error('Failed to fetch file:', error);
        showError('Failed to fetch file: ' + error.message);
        walrusBlobPackage = null;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Fetch & Check Access';
    }
}

/**
 * Handle decrypt blob from Walrus
 */
async function handleDecryptBlob() {
    if (!walrusBlobPackage) {
        showError('Please fetch a file first');
        return;
    }

    const btn = document.getElementById('decryptBlobBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Accessing...';

    try {
        await performBlobDecryption(walrusBlobPackage);

        document.getElementById('walrusObjectIdInput').value = '';
        document.getElementById('blobInfo').style.display = 'none';
        document.getElementById('blobDecryptStatus').style.display = 'none';
        document.getElementById('blobDecryptActions').style.display = 'none';
        walrusBlobPackage = null;
        updateFetchBlobButton();

    } catch (error) {
        console.error('Access failed:', error);
        showError('Access failed: ' + error.message);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Access & Download';
    }
}

/**
 * Handle subscribe and access blob
 */
async function handlePayAndDecryptBlob() {
    if (!walrusBlobPackage) {
        showError('Please fetch a file first');
        return;
    }

    const btn = document.getElementById('payAndDecryptBtn');
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Paying...';

    try {
        showInfo('Subscribing...');
        await payForAccess(walrusBlobPackage.payStationId);
        showSuccess('Subscribed!');

        btn.innerHTML = '<span class="spinner"></span> Accessing...';
        await performBlobDecryption(walrusBlobPackage);

        document.getElementById('walrusObjectIdInput').value = '';
        document.getElementById('blobInfo').style.display = 'none';
        document.getElementById('blobDecryptStatus').style.display = 'none';
        document.getElementById('blobDecryptActions').style.display = 'none';
        walrusBlobPackage = null;
        updateFetchBlobButton();

        await handleRefreshCapabilities();

    } catch (error) {
        console.error('Subscribe and access failed:', error);
        showError('Failed: ' + error.message);
        btn.disabled = false;
        btn.textContent = originalText;
    }
}

/**
 * Perform blob decryption (shared logic)
 */
async function performBlobDecryption(pkg) {
    showInfo('Accessing file...');

    const address = getCurrentAddress();
    const capabilityId = await findCapabilityForStation(pkg.payStationId, address);

    if (!capabilityId) {
        throw new Error('You don\'t have a subscription for this channel');
    }

    showInfo('Unlocking file...');
    const encryptedKeyBytes = fromBase64(pkg.encryptedKey);
    const symmetricKeyBytes = await decryptSymmetricKey(
        encryptedKeyBytes,
        pkg.payStationId,
        capabilityId
    );

    const symmetricKey = await importSymmetricKey(symmetricKeyBytes);

    const encryptedFileBytes = fromBase64(pkg.encryptedFile);
    const ivBytes = fromBase64(pkg.iv);
    const decryptedData = await decryptFile(encryptedFileBytes, symmetricKey, ivBytes);

    let filename, fileData;
    if (pkg.version === '2.0') {
        const dataView = new DataView(decryptedData);
        const filenameLength = dataView.getUint32(0, false);
        const filenameBytes = new Uint8Array(decryptedData, 4, filenameLength);
        filename = new TextDecoder().decode(filenameBytes);
        fileData = decryptedData.slice(4 + filenameLength);
    } else {
        filename = pkg.filename || 'downloaded-file';
        fileData = decryptedData;
    }

    downloadFile(fileData, filename);
    showSuccess('File downloaded!');
}

/**
 * Handle encrypted file selection (local file)
 */
async function handleEncryptedFileSelect(e) {
    const file = e.target.files[0];
    if (!file) {
        encryptedPackage = null;
        document.getElementById('decryptBtn').disabled = true;
        return;
    }

    try {
        const json = await readFileAsText(file);
        encryptedPackage = JSON.parse(json);

        if (!encryptedPackage.payStationId || !encryptedPackage.encryptedFile || !encryptedPackage.encryptedKey) {
            throw new Error('Invalid file format');
        }

        const version = encryptedPackage.version || '1.0';
        if (version !== '1.0' && version !== '2.0') {
            throw new Error(`Unsupported file version: ${version}`);
        }
        encryptedPackage.version = version;

        const address = getCurrentAddress();
        const capabilityId = await findCapabilityForStation(encryptedPackage.payStationId, address);

        const statusDiv = document.getElementById('decryptStatus');
        statusDiv.style.display = 'block';

        if (capabilityId) {
            statusDiv.innerHTML = 'You have access';
            statusDiv.style.borderColor = '#c3e6cb';
            statusDiv.style.backgroundColor = '#d4edda';
            document.getElementById('decryptBtn').disabled = false;
            document.getElementById('payForDecryptBtn').style.display = 'none';
        } else {
            const stationDetails = await getPayStationDetails(encryptedPackage.payStationId);
            const price = formatSUI(stationDetails.amount);

            statusDiv.innerHTML = `Subscribe for ${price} SUI to access`;
            statusDiv.style.borderColor = '#ffeeba';
            statusDiv.style.backgroundColor = '#fff3cd';
            document.getElementById('decryptBtn').disabled = true;

            const payBtn = document.getElementById('payForDecryptBtn');
            payBtn.style.display = 'inline-block';
            payBtn.textContent = `Subscribe for ${price} SUI`;
            payBtn.onclick = () => handlePayForDecrypt(encryptedPackage.payStationId);
        }
    } catch (error) {
        console.error('Failed to read encrypted file:', error);
        showError('Invalid file: ' + error.message);
        e.target.value = '';
        encryptedPackage = null;
        document.getElementById('decryptBtn').disabled = true;
    }
}

/**
 * Handle pay for decrypt (local file)
 */
async function handlePayForDecrypt(stationId) {
    const btn = document.getElementById('payForDecryptBtn');
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Subscribing...';

    try {
        showInfo('Subscribing...');
        await payForAccess(stationId);
        showSuccess('Subscribed!');

        const address = getCurrentAddress();
        const capabilityId = await findCapabilityForStation(stationId, address);

        const statusDiv = document.getElementById('decryptStatus');
        if (capabilityId) {
            statusDiv.innerHTML = 'You have access';
            statusDiv.style.borderColor = '#c3e6cb';
            statusDiv.style.backgroundColor = '#d4edda';
            document.getElementById('decryptBtn').disabled = false;
            btn.style.display = 'none';

            await handleRefreshCapabilities();
        }
    } catch (error) {
        console.error('Subscription failed:', error);
        showError('Subscription failed: ' + error.message);
        btn.disabled = false;
        btn.textContent = originalText;
    }
}

/**
 * Handle decrypt file (local file)
 */
async function handleDecryptFile() {
    if (!encryptedPackage) {
        showError('Please select a file');
        return;
    }

    const btn = document.getElementById('decryptBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Accessing...';

    try {
        await performBlobDecryption(encryptedPackage);

        document.getElementById('encryptedFileInput').value = '';
        encryptedPackage = null;
        document.getElementById('decryptStatus').style.display = 'none';
        document.getElementById('decryptBtn').disabled = true;
    } catch (error) {
        console.error('Access failed:', error);
        showError('Access failed: ' + error.message);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Access & Download';
    }
}

/**
 * Handle refresh capabilities
 */
async function handleRefreshCapabilities() {
    if (!isWalletConnected()) return;

    const noCapabilitiesMsg = document.getElementById('noCapabilitiesMessage');
    const capsList = document.getElementById('myCapabilities');

    capsList.innerHTML = '<div class="loading-state"><span class="spinner"></span></div>';
    if (noCapabilitiesMsg) noCapabilitiesMsg.style.display = 'none';

    try {
        const address = getCurrentAddress();
        const capabilities = await queryUserCapabilities(address);

        capsList.innerHTML = '';

        if (capabilities.length === 0) {
            if (noCapabilitiesMsg) noCapabilitiesMsg.style.display = 'block';
            return;
        }

        const stationCache = {};
        for (const cap of capabilities) {
            const stationId = '0x' + cap.forId.map(b => b.toString(16).padStart(2, '0')).join('');

            let details = stationCache[stationId];
            if (details === undefined) {
                try {
                    details = await getPayStationDetails(stationId);
                    stationCache[stationId] = details;
                } catch (e) {
                    stationCache[stationId] = null;
                }
            }

            const item = createCapabilityListItem(cap, details);
            capsList.appendChild(item);
        }
    } catch (error) {
        console.error('Failed to refresh capabilities:', error);
        capsList.innerHTML = '';
        showError('Failed to load subscriptions');
    }
}

/**
 * Create capability list item element
 */
function createCapabilityListItem(capability, stationDetails) {
    const div = document.createElement('div');
    div.className = 'subscription-item';

    const stationId = '0x' + capability.forId.map(b => b.toString(16).padStart(2, '0')).join('');
    const priceDisplay = stationDetails
        ? `${formatSUI(stationDetails.amount)} SUI`
        : 'Unknown';

    div.innerHTML = `
        <div class="subscription-item-header">
            <strong>Channel: ${copyableId(stationId)}</strong>
            <div class="channel-actions">
                <button class="btn btn-primary btn-sm show-files-toggle">Files &#9650;</button>
                <button class="btn btn-secondary btn-sm copy-station-btn" title="Copy Channel ID">Copy ID</button>
                <button class="btn btn-sm delete-channel-btn" title="Delete subscription">Delete</button>
            </div>
        </div>
        <div class="subscription-info">
            <span>Price: ${priceDisplay}</span>
        </div>
        <div class="channel-files-container" style="display: none;"></div>
    `;

    // Copy ID
    div.querySelector('.copy-station-btn').addEventListener('click', () => {
        copyToClipboard(stationId);
        showSuccess('Channel ID copied!');
    });

    // Delete subscription
    div.querySelector('.delete-channel-btn').addEventListener('click', async () => {
        if (!confirm('Delete this subscription? You will lose access to this channel\'s files.')) return;
        try {
            showInfo('Deleting subscription...');
            await burnCapability(capability.capabilityId);
            showSuccess('Subscription deleted');
            div.remove();
        } catch (error) {
            showError('Failed to delete: ' + error.message);
        }
    });

    // Files toggle
    const filesContainer = div.querySelector('.channel-files-container');
    const filesBtn = div.querySelector('.show-files-toggle');
    let filesLoaded = false;

    filesBtn.addEventListener('click', async () => {
        if (filesContainer.style.display === 'none') {
            filesContainer.style.display = 'block';
            filesBtn.textContent = 'Files \u25BC';

            if (!filesLoaded) {
                filesContainer.innerHTML = '<span class="spinner"></span> Loading files...';
                try {
                    let channelBlobs = [];
                    if (stationDetails && stationDetails.beneficiary) {
                        let allBlobs = beneficiaryBlobCache[stationDetails.beneficiary];
                        if (!allBlobs) {
                            allBlobs = await getUserEncryptedBlobs(stationDetails.beneficiary);
                            beneficiaryBlobCache[stationDetails.beneficiary] = allBlobs;
                        }
                        channelBlobs = allBlobs.filter(b => b.payStationId === stationId);
                    }

                    if (channelBlobs.length > 0) {
                        const currentEpoch = await getCurrentEpoch();
                        filesContainer.innerHTML = `<small class="help-text">${channelBlobs.length} file${channelBlobs.length !== 1 ? 's' : ''} available</small>`;
                        for (const blob of channelBlobs) {
                            filesContainer.appendChild(createSubscriptionFileItem(blob, currentEpoch));
                        }
                    } else {
                        filesContainer.innerHTML = '<small class="help-text">No files yet</small>';
                    }
                    filesLoaded = true;
                } catch (error) {
                    filesContainer.innerHTML = '<small class="help-text">Failed to load files</small>';
                }
            }
        } else {
            filesContainer.style.display = 'none';
            filesBtn.textContent = 'Files \u25B2';
        }
    });

    return div;
}

// Initialize app when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
