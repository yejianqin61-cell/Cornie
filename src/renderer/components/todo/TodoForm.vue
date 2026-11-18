<script setup>
import { Plus, Loader2 } from '@lucide/vue'
import { Button } from 'neobrutalism-vue'
import AppInput from '../common/AppInput.vue'
import { ref, watch } from 'vue'

const props = defineProps({
  submitting: { type: Boolean, default: false },
  resetKey: { type: Number, default: 0 },
  categories: { type: Array, default: () => [] },
})

const emit = defineEmits(['create'])

const title = ref('')
const categoryId = ref('')
const dueAt = ref('')

watch(
  () => props.resetKey,
  () => {
    title.value = ''
    categoryId.value = ''
    dueAt.value = ''
  }
)

function submit() {
  if (!title.value.trim() || props.submitting) return
  const category = props.categories.find((item) => item.id === categoryId.value)
  const picked = category ? { id: category.id, name: category.name } : null
  if (dueAt.value) emit('create', title.value.trim(), picked, dueAt.value)
  else if (picked) emit('create', title.value.trim(), picked)
  else emit('create', title.value.trim())
}
</script>

<template>
  <div class="todo-form">
    <AppInput
      v-model="title"
      placeholder="新增待办..."
      class="todo-form-input"
      :disabled="submitting"
      @keydown.enter="submit"
    />
    <select
      v-if="categories.length > 0"
      v-model="categoryId"
      class="todo-form-category"
      data-testid="todo-category-select"
    >
      <option value="">无类目</option>
      <option v-for="category in categories" :key="category.id" :value="category.id">{{ category.name }}</option>
    </select>
    <input
      v-model="dueAt"
      type="datetime-local"
      class="todo-form-due"
      title="提醒时间（可选）"
      data-testid="todo-due-input"
      :disabled="submitting"
    />
    <Button variant="neutral" size="sm" :disabled="submitting" @click="submit">
      <Loader2 v-if="submitting" :size="14" class="spin" />
      <Plus v-else :size="14" />
      {{ submitting ? '添加中...' : '添加' }}
    </Button>
  </div>
</template>

<style scoped>
.todo-form {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.todo-form-input {
  flex: 1;
}

.todo-form-due,
.todo-form-category {
  border: 2px solid #000;
  border-radius: 0.5rem;
  padding: 0.3rem 0.5rem;
  background: #fff;
  font-size: 0.85rem;
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
