<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Command } from '../../src/shared/api.ts'
import { errorText } from '../host.ts'
import Sheet from '../components/Sheet.vue'
import EmailVerification from './EmailVerification.vue'

const props = defineProps<{ command: Command }>()
const emit = defineEmits<{ back: [], legacy: [], reset: [] }>()
const email = ref('')
const code = ref('')
const password = ref('')
const again = ref('')
const busy = ref(false)
const sending = ref(false)
const error = ref('')
const disabled = computed(() => busy.value || sending.value)
async function submit() {
  if (disabled.value) return
  if (password.value !== again.value) { error.value = '两次输入的新密码不一致'; return }
  error.value = ''
  busy.value = true
  try {
    await props.command('email.reset', { email:email.value.trim(), code:code.value, newPassword:password.value })
    password.value = again.value = code.value = ''
    emit('reset')
  } catch (e) {
    error.value = errorText(e)
  } finally { busy.value = false }
}
</script>
<template>
  <Sheet title="找回密码" :width="400" :busy="disabled" @close="emit('back')">
    <form class="m-form reset" @submit.prevent="submit">
      <EmailVerification :command="command" purpose="reset" :busy="busy"
        v-model:email="email" v-model:code="code" v-model:sending="sending" v-model:error="error"/>
      <label class="m-label">新密码
        <input v-model="password" name="newPassword" type="password" class="m-input" required :disabled="disabled"
          minlength="8" maxlength="2048" autocomplete="new-password" placeholder="至少 8 个字符">
      </label>
      <label class="m-label">确认新密码
        <input v-model="again" type="password" class="m-input" required :disabled="disabled"
          minlength="8" maxlength="2048" autocomplete="new-password" placeholder="再次输入新密码">
      </label>
      <p v-if="error" class="m-error" role="alert">{{error}}</p>
      <button class="m-primary" type="submit" :disabled="disabled">{{busy?'正在重置…':'重置密码'}}</button>
      <div class="m-row">
        <button type="button" class="m-text" :disabled="disabled" @click="emit('legacy')">未绑定邮箱？使用旧方式</button>
        <button type="button" class="m-text" :disabled="disabled" @click="emit('back')">返回登录</button>
      </div>
    </form>
  </Sheet>
</template>
<style scoped>
.reset { gap: 10px; }
.reset > .m-row { justify-content: space-between; flex-wrap: wrap; }
@media (max-height: 570px) {
  .reset, .reset :deep(.verify-fields) { gap: 8px; }
  .reset :deep(.m-label) { gap: 3px; font-size: 13px; }
  .reset :deep(.verify-input), .reset .m-input { height: 38px; padding-block: 6px; }
  .reset :deep(.verify-input) { padding-block: 0; }
  .reset .m-error { padding-block: 5px; }
}
</style>
