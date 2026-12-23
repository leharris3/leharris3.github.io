# A post with `unlisted: true` in its front matter is published at its usual address but left out of every
# list: the blog index, related posts, search, the feed and the sitemap.
module Jekyll
  class UnlistedPosts < Generator
    priority :highest

    def generate(site)
      unlisted, listed = site.posts.docs.partition { |post| post.data['unlisted'] }
      return if unlisted.empty?

      site.posts.docs.replace(listed)
      unlisted.each { |post| post.data['sitemap'] = false }

      # Jekyll still renders and writes them from here.
      site.collections['unlisted'] = Collection.new(site, 'unlisted')
      site.collections['unlisted'].docs.concat(unlisted)
    end
  end
end
