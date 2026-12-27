<script setup lang="ts">
import { hasNextPage } from "../../utils/providers";

const props = defineProps<{ page: number; count: number; limit: number; loading: boolean; provider: string }>();

const emit = defineEmits<{ change: [page: number] }>();
</script>

<template>
  <div class="console-controls" aria-label="Pages">
    <UButton
      color="neutral"
      variant="subtle"
      square
      icon="i-lucide-chevron-left"
      aria-label="Previous page"
      :disabled="page <= 1 || loading"
      @click="emit('change', page - 1)"
    />
    <span>Page {{ page }}</span>
    <UButton
      color="neutral"
      variant="subtle"
      square
      icon="i-lucide-chevron-right"
      aria-label="Next page"
      :disabled="loading || !hasNextPage(props)"
      @click="emit('change', page + 1)"
    />
  </div>
</template>
