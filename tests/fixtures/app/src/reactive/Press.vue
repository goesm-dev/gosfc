<template>
  <button class="press" @click="Press"><slot /></button>
</template>

<script setup lang="go">
import "github.com/goesm-dev/gosfc/vue"

emit := vue.Emitter()

// The root element has a DOM event of the same name.
func Press() { emit("click") }
</script>
