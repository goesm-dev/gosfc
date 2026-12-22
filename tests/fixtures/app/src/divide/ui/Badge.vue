<template>
  <p class="badge">{{ Text }}</p>
</template>

<script setup lang="go">
import (
	"strconv"

	"example.com/fixture/src/divide/words"
)

var Text = strconv.Itoa(words.Next()) + " " + words.ForBadge("badge")
</script>
