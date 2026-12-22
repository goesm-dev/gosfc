<template>
  <i class="avatar" :style="{ color: person.color }" aria-hidden="true">{{ initial }}</i>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { people } from "./ticket";

const props = defineProps<{ id: string }>();

const person = computed(() => people[props.id]);
const initial = computed(() => [...person.value.name][0] ?? "?");
</script>
