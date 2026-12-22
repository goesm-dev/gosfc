<template>
  <span v-for="id in ids" :key="id" class="person"><Avatar :id="id" />{{ people[id].name }}</span>
</template>

<script setup lang="ts">
import Avatar from "./Avatar.vue";
import { people } from "./ticket";

defineProps<{ ids: string[] }>();
</script>
