import { realpathSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'

/** Credential folders and files under home, refused even inside a worktree. */
const HOME_DENIED = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.config/gcloud',
  '.kube',
  '.config/gh',
  '.config/op',
  '.password-store',
  '.config/hub',
  '.docker/config.json',
  '.netrc',
  '.git-credentials',
  '.config/git/credentials',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.gem/credentials',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.terraform.d/credentials.tfrc.json',
  '.vault-token',
  '.pgpass',
  '.my.cnf',
  '.claude/.credentials.json',
  '.zsh_history',
  '.bash_history',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Safari',
  'Library/Containers/com.apple.Safari',
  'Library/Mail',
  'Library/Messages',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Arc',
  'Library/Application Support/Firefox',
  'Library/Application Support/Vivaldi',
]

const SYSTEM_DENIED = ['/Library/Keychains']

/** Folder names refused wherever they are, as a dotfiles repo keeps them. */
const SEGMENT_DENIED = ['.ssh', '.gnupg']

const ENV_ALLOWED = ['.example', '.sample', '.template', '.dist']
const KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa']
const KEY_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.kdbx']

export type SensitivePathOptions = {
  home: string
  /** The service's data folder, which holds its key and stored tokens. */
  dataDir: string
  /** The worktree folders, inside which `.env` files and key names are allowed. */
  roots: string[]
}

const real = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Whether `path` is `root` or inside it, by whole path segment. */
export const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

const secretName = (name: string) => {
  if (name === '.env' || (name.startsWith('.env.') && !ENV_ALLOWED.some((suffix) => name.endsWith(suffix)))) return true
  return KEY_PREFIXES.some((prefix) => name.startsWith(prefix)) || KEY_SUFFIXES.some((suffix) => name.endsWith(suffix))
}

/**
 * Whether Gouda should refuse to show the file at `realPath`, which must already have its symlinks
 * resolved. Home, the data folder and the roots are resolved here, and so is each credential location under
 * home, so one linked into a dotfiles folder is refused there too. Those locations, any `.ssh` or `.gnupg`
 * folder, the keychains and the data folder are always refused; `.env` files and private-key names only
 * outside the roots. Matching is by whole path segment, ignoring case on macOS.
 */
export function isSensitivePath(realPath: string, options: SensitivePathOptions): boolean {
  const fold = process.platform === 'darwin' ? (path: string) => path.toLowerCase() : (path: string) => path
  const path = fold(realPath)
  const underHome = HOME_DENIED.map((entry) => resolve(real(options.home), entry))
  const denied = [...underHome, ...underHome.map(real), ...SYSTEM_DENIED, real(options.dataDir)].map(fold)
  if (denied.some((entry) => within(path, entry))) return true
  if (path.split(sep).some((segment) => SEGMENT_DENIED.includes(segment))) return true
  if (options.roots.some((root) => within(path, fold(real(root))))) return false
  return secretName(basename(path))
}
