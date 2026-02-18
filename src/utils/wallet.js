/**
 * Wallet Management Utilities
 * Handles wallet connection, disconnection, session restore, and account change detection.
 * Follows the Sui Wallet Standard with support for multiple wallets/accounts.
 */

import { getWallets } from '@mysten/wallet-standard';

// ==================== localStorage Keys ====================

const STORAGE_KEY_WALLET = 'turnstile:lastWalletName';
const STORAGE_KEY_ACCOUNT = 'turnstile:lastAccountAddress';

// ==================== Module State ====================

let currentWallet = null;
let currentAccount = null;
let eventsUnsubscribe = null;
let visibilityHandler = null;
let accountChangeCallbacks = [];
let accountPickerFn = null;

// ==================== Helpers ====================

function isSuiWallet(wallet) {
    return wallet.chains?.some(chain => chain.startsWith('sui:'));
}

function isSuiAccount(account) {
    return account.chains?.some(chain => chain.startsWith('sui:'));
}

// ==================== Event Subscription ====================

/**
 * Subscribe to wallet standard:events for account changes.
 * Some wallets emit 'change' when the user switches accounts in the extension.
 */
function subscribeToEvents() {
    if (eventsUnsubscribe) eventsUnsubscribe();
    eventsUnsubscribe = null;

    if (!currentWallet?.features?.['standard:events']) return;

    eventsUnsubscribe = currentWallet.features['standard:events'].on('change', (properties) => {
        if (!properties.accounts) return;

        const accounts = properties.accounts.filter(isSuiAccount);
        if (accounts.length === 0) {
            // Wallet revoked access
            currentWallet = null;
            currentAccount = null;
            localStorage.removeItem(STORAGE_KEY_WALLET);
            localStorage.removeItem(STORAGE_KEY_ACCOUNT);
            notifyAccountChange(null);
            return;
        }

        // Check if our current account is still in the list
        const savedAddress = currentAccount?.address;
        if (accounts.find(a => a.address === savedAddress)) return; // no change

        // Account changed — use first account
        currentAccount = accounts[0];
        localStorage.setItem(STORAGE_KEY_ACCOUNT, currentAccount.address);
        notifyAccountChange(currentAccount);
    });
}

/**
 * Poll wallet.accounts on tab focus as fallback for wallets that
 * don't reliably emit standard:events (e.g. Slush).
 */
function startVisibilityPolling() {
    if (visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
    }

    visibilityHandler = () => {
        if (document.visibilityState !== 'visible') return;
        if (!currentWallet) return;

        const accounts = (currentWallet.accounts || []).filter(isSuiAccount);
        if (accounts.length === 0) return;

        const savedAddress = currentAccount?.address;
        if (accounts.find(a => a.address === savedAddress)) return; // no change

        currentAccount = accounts[0];
        localStorage.setItem(STORAGE_KEY_ACCOUNT, currentAccount.address);
        notifyAccountChange(currentAccount);
    };

    document.addEventListener('visibilitychange', visibilityHandler);
}

/**
 * Clean up event subscription and visibility polling.
 */
function cleanupMonitoring() {
    if (eventsUnsubscribe) {
        eventsUnsubscribe();
        eventsUnsubscribe = null;
    }
    if (visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
        visibilityHandler = null;
    }
}

// ==================== Account Change Pub/Sub ====================

function notifyAccountChange(account) {
    for (const cb of accountChangeCallbacks) {
        try { cb(account); } catch (e) { console.error('Account change callback error:', e); }
    }
}

/**
 * Subscribe to account changes (from wallet events or visibility polling).
 * @param {Function} callback - Called with the new account, or null if disconnected
 * @returns {Function} Unsubscribe function
 */
export function onAccountChange(callback) {
    accountChangeCallbacks.push(callback);
    return () => {
        accountChangeCallbacks = accountChangeCallbacks.filter(cb => cb !== callback);
    };
}

/**
 * Register a UI picker function for selecting among multiple accounts.
 * @param {Function} fn - (accounts) => Promise<account|null>
 */
export function setAccountPicker(fn) {
    accountPickerFn = fn;
}

// ==================== Public API ====================

/**
 * Get list of available Sui wallets
 */
export function getAvailableWallets() {
    return getWallets().get().filter(isSuiWallet);
}

/**
 * Connect to a wallet. If multiple accounts, calls the registered account picker.
 * @param {Object} wallet - Wallet object from getWallets()
 * @returns {Promise<Object|null>} Connected account, or null if user cancelled
 */
export async function connectWallet(wallet) {
    try {
        const result = await wallet.features['standard:connect'].connect();
        let accounts = (result?.accounts || []).filter(isSuiAccount);

        if (accounts.length === 0) {
            throw new Error('No Sui accounts found');
        }

        let account;
        if (accounts.length === 1) {
            account = accounts[0];
        } else if (accountPickerFn) {
            account = await accountPickerFn(accounts);
            if (!account) return null; // user cancelled
        } else {
            account = accounts[0];
        }

        currentWallet = wallet;
        currentAccount = account;

        localStorage.setItem(STORAGE_KEY_WALLET, wallet.name);
        localStorage.setItem(STORAGE_KEY_ACCOUNT, account.address);

        subscribeToEvents();
        startVisibilityPolling();

        return currentAccount;
    } catch (error) {
        // Clean up partial state
        currentWallet = null;
        currentAccount = null;
        console.error('Failed to connect wallet:', error);
        throw error;
    }
}

/**
 * Disconnect the current wallet. Revokes authorization so the next
 * connect() will re-prompt the user.
 */
export async function disconnectWallet() {
    cleanupMonitoring();

    try {
        await currentWallet?.features?.['standard:disconnect']?.disconnect();
    } catch (error) {
        console.error('Error disconnecting wallet:', error);
    }

    currentWallet = null;
    currentAccount = null;
    localStorage.removeItem(STORAGE_KEY_WALLET);
    localStorage.removeItem(STORAGE_KEY_ACCOUNT);
    // Clean up legacy key
    localStorage.removeItem('lastConnectedWallet');
}

/**
 * Get current connected wallet
 */
export function getCurrentWallet() {
    return currentWallet;
}

/**
 * Get current connected account
 */
export function getCurrentAccount() {
    return currentAccount;
}

/**
 * Get current account address
 */
export function getCurrentAddress() {
    return currentAccount?.address || null;
}

/**
 * Check if wallet is connected
 */
export function isWalletConnected() {
    return currentWallet !== null && currentAccount !== null;
}

// ==================== Session Restore ====================

/**
 * Try to silently reconnect a previously authorized wallet.
 * Checks pre-populated accounts first, then tries connect({silent: true}).
 */
async function trySilentConnect(wallet, savedAddress) {
    let accounts = [];

    // Check pre-populated accounts (live array for authorized sites)
    if (wallet.accounts?.length > 0) {
        accounts = [...wallet.accounts];
    }

    // Fall back to silent connect
    if (accounts.length === 0) {
        try {
            const result = await wallet.features['standard:connect'].connect({ silent: true });
            accounts = result?.accounts ? [...result.accounts] : [];
        } catch (error) {
            console.warn('Silent connect failed:', error);
            return null;
        }
    }

    accounts = accounts.filter(isSuiAccount);
    if (accounts.length === 0) return null;

    // Prefer the previously used account
    const account = (savedAddress && accounts.find(a => a.address === savedAddress))
        || accounts[0];

    currentWallet = wallet;
    currentAccount = account;

    localStorage.setItem(STORAGE_KEY_WALLET, wallet.name);
    localStorage.setItem(STORAGE_KEY_ACCOUNT, account.address);

    subscribeToEvents();
    startVisibilityPolling();

    return currentAccount;
}

/**
 * Auto-connect to last used wallet on page load.
 * Uses a retry loop (3 attempts, 500ms apart) to handle asynchronously
 * loading wallet extensions.
 */
export async function autoConnect() {
    // Read new keys, fall back to legacy key for migration
    const lastWalletName = localStorage.getItem(STORAGE_KEY_WALLET)
        || localStorage.getItem('lastConnectedWallet');
    if (!lastWalletName) return null;

    const savedAddress = localStorage.getItem(STORAGE_KEY_ACCOUNT);
    const registry = getWallets();

    for (let attempt = 0; attempt < 3; attempt++) {
        const wallets = registry.get().filter(isSuiWallet);
        const wallet = wallets.find(w => w.name === lastWalletName);

        if (wallet) {
            const account = await trySilentConnect(wallet, savedAddress);
            if (account) {
                // Clean up legacy key after successful migration
                localStorage.removeItem('lastConnectedWallet');
                return account;
            }
            return null;
        }

        // Wallet not registered yet — wait and retry
        if (attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }

    return null;
}

// ==================== Transaction Signing ====================

/**
 * Sign a personal message
 * @param {string|Uint8Array} message - Message to sign
 * @returns {Promise<Object>} Signature result with signature and bytes
 */
export async function signPersonalMessage(message) {
    if (!currentWallet || !currentAccount) {
        throw new Error('Wallet not connected');
    }

    const messageBytes = typeof message === 'string'
        ? new TextEncoder().encode(message)
        : message;

    const result = await currentWallet.features['sui:signPersonalMessage'].signPersonalMessage({
        message: messageBytes,
        account: currentAccount,
    });

    return result;
}

/**
 * Sign and execute a transaction
 * @param {Object} transaction - Transaction object
 * @param {Object} suiClient - SuiClient instance
 * @returns {Promise<Object>} Transaction result
 */
export async function signAndExecuteTransaction(transaction, suiClient) {
    if (!currentWallet || !currentAccount) {
        throw new Error('Wallet not connected');
    }

    const result = await currentWallet.features['sui:signAndExecuteTransactionBlock']
        .signAndExecuteTransactionBlock({
            transactionBlock: transaction,
            account: currentAccount,
            chain: 'sui:mainnet',
        });

    const txResponse = await suiClient.waitForTransaction({
        digest: result.digest,
        options: { showEffects: true },
    });

    return txResponse;
}
