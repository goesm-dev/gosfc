<template>
  <p class="text">{{ Text }}</p>
</template>

<script setup lang="go">
import (
	"strconv"

	"example.com/fixture/src/divide/words"
)

var Text = strconv.Itoa(words.Next()) + " " + words.ForTwo()
</script>
