import { shallowRef } from 'vue'
import type { useReviewStore } from '../../stores/review'
import { requestStudyImport } from '../hostMessages'
import { publicStudyMode, publicStudySignedIn } from '../studyIdentity'

const NEEDS_ACCOUNT = /\.(pdf|png|jpe?g|webp|gif|bmp|tiff?|hei[cf])$/i

/** What a visitor chose although it needs an account: kept here, the import goes on after the sign-in. */
export const waitingFiles = shallowRef<File[]>([])

export const needsAccount = (file: File) => NEEDS_ACCOUNT.test(file.name) || /^image\/|\/pdf$/.test(file.type)

/** Every way in (the box, the shelf, a drop anywhere) ends here: the import page takes the files over. */
export function takeFiles(store: ReturnType<typeof useReviewStore>, files: File[]) {
  if (!files.length || store.importing || store.submitting) return
  store.openStation('import')
  const visitor = publicStudyMode() && !publicStudySignedIn()
  // Everything waits together: what a visitor imports now would stay behind in the visitor's own shelf.
  if (visitor && window.parent !== window && (store.importMode === 'material' || files.some(needsAccount))) {
    waitingFiles.value = files
    requestStudyImport(files, store.importMode, store.recentSets.length > 0)
    return
  }
  waitingFiles.value = []
  void store.importFiles(files)
}

/** The parts of an import that come over the line, fetched while somebody is still choosing a file. */
export function warmImporters(name?: string) {
  const quiet = () => {}
  if (!publicStudyMode()) return
  import('./publicImport').catch(quiet)
  if (!name || /\.docx$/i.test(name)) {
    import('./docxText').then(({ warmDocx }) => warmDocx()).catch(quiet)
    import('./docxFigures').catch(quiet)
  }
}
