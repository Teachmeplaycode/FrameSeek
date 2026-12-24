<script setup lang="ts">
import { RefreshCw } from 'lucide-vue-next'
import { useAccountBanks } from '../stores/accountBanks'
import { useReviewStore } from '../stores/review'

/** Which banks travel with the account. On a phone it says something only when there is something to do. */
defineProps<{ localOnly: number; brief?: boolean }>()
const store = useReviewStore()
const account = useAccountBanks()
</script>

<template>
  <div class="account-banks">
    <label class="check"><input v-model="store.syncNewBanks" type="checkbox" :disabled="store.importing" /> 同步新题库到账号</label>
    <button type="button" class="btn-ghost" :disabled="account.loading" @click="account.refresh()">
      <RefreshCw :size="15" :class="{ spin: account.loading }" aria-hidden="true" />
      {{ account.loading ? '正在刷新' : '刷新题库' }}
    </button>
    <p v-if="account.loaded && !account.message && localOnly" class="muted small">
      {{ localOnly }} 套题库仅存本机。点对应题库的「同步到账号」，就能在其他设备打开。
    </p>
    <p v-else-if="!brief" class="muted small">{{ store.syncNewBanks ? '用同一账号跨设备同步题库、作答进度、错题本与记忆曲线。' : '新题库仅存本机，已同步的题库继续更新。' }}</p>
    <p v-if="account.message" class="small text-alert" role="alert">{{ account.message }} 已下载的题库仍可练习。</p>
  </div>
</template>

<style scoped>
.account-banks { display: flex; flex-wrap: wrap; align-items: center; gap: 0 24px; margin-bottom: 28px; }
.account-banks .check { min-height: 40px; font-size: 14px; }
.account-banks p { width: 100%; }
@media (max-width: 760px) {
  .account-banks { justify-content: space-between; margin: 0; }
  .account-banks .check, .account-banks .btn-ghost { min-height: 44px; font-size: 14px; }
  .account-banks p { padding-bottom: 8px; }
}
</style>
