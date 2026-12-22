<template>
  <p class="badge">{{ Text }}</p>
</template>

<script setup lang="go">
import (
	"fmt"

	"example.com/fixture/src/divide/words"
)

var Text = fmt.Sprint(words.Next(), " ", words.Badge("badge"))
</script>
